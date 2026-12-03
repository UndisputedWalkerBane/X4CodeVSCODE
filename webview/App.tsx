import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  AgentId,
  ApiModelSettingsTarget,
  ApiProviderBinding,
  ApiProviderOption,
  Attachment,
  AttachmentDraftContext,
  HostToWebview,
  MultiChatDescriptor,
  ProjectInfo,
  SettingsSnapshot,
  SlashCommandInfo,
  SentUserMessage,
  WebviewToHost,
} from "../src/shared/protocol";

import { projectKey } from "../src/shared/projectIdentity";
import { isImageAttachment, MAX_ATTACHMENT_BYTES } from "../src/shared/attachments";
import { appendFilePaths, countDropNames, droppedBasename, droppedLocalPaths, hasFileDropType } from "./fileDropPaths";
import { apiImageInputError, isValidApiModelId } from "../src/apiModelParameters";
import { AgentDefaultsSettings } from "./AgentDefaultsSettings";
import { TaskCheckpoint, type TaskSnapshot } from "./TaskCheckpoint";
import { ProjectAccesses, type ProjectAccessSnapshot, type ProjectAccessTestResult } from "./ProjectAccesses";
import { appendTaskCheckpoint, isTaskIdentity } from "../src/shared/taskState";

import {
  beginServerTest, finishServerTest, idleServerTest, reconcileServerTest, serverTestFingerprint,
  type ServerTestDraft, type ServerTestState,
} from "./serverTestState";

declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewToHost): void;
  setState?(state: unknown): void;
};
const vscode = acquireVsCodeApi();
/** Мобильный клиент (страница из remoteServer): без нативных диалогов VS Code. */
const REMOTE = Boolean((window as unknown as { __AGENT_HUB_REMOTE__?: boolean }).__AGENT_HUB_REMOTE__);
/** Где открыт чат в VS Code: боковая панель (view) или вкладка редактора (panel). */
const IN_PANEL =
  (window as unknown as { __AGENT_HUB_SURFACE__?: string }).__AGENT_HUB_SURFACE__ === "panel";
const IN_MULTI_PANEL =
  (window as unknown as { __AGENT_HUB_SURFACE__?: string }).__AGENT_HUB_SURFACE__ === "multi-panel";

const CHAT_COMMAND_TYPES = new Set([
  "ready", "send", "steer", "saveTranscript", "permission", "newSession", "createParallelChat", "finishSession",
  "showSessions", "showContext", "pickModel", "pickEffort", "stop", "choose",
  "selectChatProject", "selectChatSession", "selectChatAgent", "selectApiProvider", "apiModelSettings", "applyApiModelSetting",
  "pickAttachment", "saveAttachment",
  "manageSecretEnv", "sendSecretEnv", "manageProjects", "getSettings", "saveSettings", "saveTaskState",
  "getProjectAccesses", "saveProjectAccess", "deleteProjectAccess", "testProjectAccess", "revealProjectAccess",
  "prepareMessageEdit", "editMessage",
]);
const CHAT_EVENT_TYPES = new Set([
  "busy", "activity", "sessionInfo", "userMessage", "transcript", "contextUsage", "modelInfo",
  "draftHandled", "choices", "attachmentAdded", "ask", "permissionResolved", "toolUse",
  "toolResult", "assistantText", "textDelta", "error", "info", "meta", "turnResult",
  "permissionRequest", "reset", "settings", "configJson", "openSettingsScreen", "chatProjectRejected",
  "agentInfo", "effortInfo", "apiModelOptions", "apiModelSettingSaved", "taskState",
  "projectAccesses", "projectAccessTestResult",
  "messageEditPrepared", "editMessageResult", "sendRejected",
]);

interface ProviderSelection {
  agent: AgentId;
  /** Absent for native-to-native switches, null when leaving an API provider. */
  profileId?: string | null;
}

interface ApiModelPicker {
  target: ApiModelSettingsTarget;
  requestId: string;
  values?: string[];
  notice?: string;
  error?: string;
  saveRequestId?: string;
  saveError?: string;
  manual?: boolean;
  value: string;
}

function sameApiSetting(target: ApiModelSettingsTarget, event: ApiModelSettingsTarget) {
  return event.path === target.path && event.recordId === target.recordId &&
    event.apiProfileId === target.apiProfileId && event.action === target.action;
}

// A model ID cannot contain whitespace.
const MANUAL_API_MODEL = "enter model ID";

interface SubmittedApiDraft {
  requestId: string;
  path: string;
  recordId: string;
  text: string;
  attachments: Attachment[];
}
type QueuedSend = Extract<WebviewToHost, { type: "send" }> & { sourceDraft?: SubmittedApiDraft };

function ServerAddress({ host }: { host?: string }) {
  const address = host?.trim();
  return address ? (
    <strong className="server-address" title={`Сервер: ${address}`}>
      <span className="server-address-label">сервер:</span>
      <bdi>{address}</bdi>
    </strong>
  ) : null;
}

function ProjectArchiveList({
  projects,
  onRestore,
}: {
  projects: ProjectInfo[];
  onRestore: (path: string) => void;
}) {
  return (
    <section className="project-archive-list">
      <h3>📦 Архив проектов · {projects.length}</h3>
      {projects.length === 0 && <div className="empty">В архиве пока нет проектов.</div>}
      {projects.map((project) => (
        <div className="proj-row archive-row" key={projectKey(project)}>
          <div className="archive-project-details">
            <strong className="proj-name">📦 {project.name}</strong>
            <span className="archive-path">Папка: {project.archive?.path}</span>
            <span className="archive-origin">Вернётся в: {project.path}</span>
          </div>
          {project.serverHost && <span className="proj-server">сервер: {project.serverHost}</span>}
          <button className="finish-btn" disabled={REMOTE} onClick={() => onRestore(projectKey(project))}>
            ↶ Восстановить
          </button>
        </div>
      ))}
    </section>
  );
}

type ChatItem =
  | {
      id: number;
      role: "user" | "assistant";
      text: string;
      streaming?: boolean;
      attachments?: string[];
      sentMessage?: SentUserMessage;
      /** Когда сообщение появилось (Date.now, локальное время машины). */
      ts?: number;
    }
  | { id: number; role: "tool"; toolName: string; summary: string }
  | { id: number; role: "info" | "error"; text: string }
  | {
      id: number;
      role: "meta";
      ok: boolean;
      costUsd?: number;
      durationMs?: number;
      numTurns?: number;
    }
  | {
      id: number;
      role: "permission";
      requestId: string;
      toolName: string;
      inputPreview: string;
      status: "pending" | "allowed" | "denied";
      kind?: "tool" | "question";
      question?: string;
      options?: { label: string; description?: string }[];
      answerText?: string;
    };

let nextId = 1;
let nextDraftId = 1;
const draftId = () => `message-draft-${Date.now()}-${nextDraftId++}`;

interface MessageEditDraft {
  draftId: string;
  prepareRequestId: string;
  saveRequestId?: string;
  path: string;
  sourceRecordId: string;
  sourceCreatedAt?: number;
  messageId: string;
  agent: AgentId;
  text: string;
  attachments: Attachment[];
  missingAttachments: string[];
  pendingUploads: string[];
  phase: "preparing" | "prepare-error" | "ready" | "saving";
  error?: string;
}

interface AttachmentTarget {
  path: string;
  context: AttachmentDraftContext;
  editing: boolean;
}

interface AttachmentUpload {
  id: string;
  target: AttachmentTarget;
  originalPath?: string;
  textDialogId?: string;
}

interface TextAttachmentDraft {
  id: string;
  target: AttachmentTarget;
  text: string;
  name: string;
  uploadId?: string;
  error?: string;
}

function addUploadedFiles(current: Attachment[], files: Attachment[], originalPath?: string): Attachment[] {
  if (!originalPath) return [...current, ...files.filter(file => !current.some(existing => existing.path === file.path))];
  const index = current.findIndex(file => file.path === originalPath);
  if (index < 0 || !files[0]) return current;
  return current.map((file, position) => position === index ? files[0] : file);
}

type ToolChipItem = Extract<ChatItem, { role: "tool" }>;

/** Подряд идущие вызовы инструментов схлопываются в одну раскрываемую группу. */
interface ToolGroup {
  role: "toolGroup";
  id: number;
  tools: ToolChipItem[];
}

/** Поле «свой ответ» в карточке вопроса агента. */
function QuestionCustomAnswer({ onSubmit }: { onSubmit: (text: string) => void }) {
  const [text, setText] = useState("");
  return (
    <div className="q-custom">
      <input
        value={text}
        placeholder="Свой вариант ответа…"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && text.trim()) onSubmit(text.trim());
        }}
      />
      <button disabled={!text.trim()} onClick={() => onSubmit(text.trim())}>
        Ответить
      </button>
    </div>
  );
}

/**
 * Похоже ли содержимое инлайн-кода на путь к файлу? Такие фрагменты
 * рендерятся кликабельной плашкой (открытие в редакторе). Осторожная
 * эвристика: не путать с URL-роутами (/api/…), флагами и доменами.
 */
function detectFilePath(raw: string): string | null {
  const t = raw.trim();
  if (t.length < 3 || t.length > 260) return null;
  if (/[\n`]/.test(t)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return null; // URL
  if (/^[A-Za-z]:[\\/]/.test(t)) return t; // Windows-путь
  if (t.startsWith("~/")) return t;
  if (t.startsWith("/")) {
    // Абсолютный путь: типичный корень ФС или расширение файла в конце.
    if (/^\/(Users|home|var|etc|tmp|opt|srv|private|Applications|Library)\//.test(t)) return t;
    const hasExt = /\.[A-Za-z][A-Za-z0-9]{0,5}$/.test(t);
    return hasExt && t.split("/").length >= 3 ? t : null;
  }
  // Относительный путь или голое имя файла: без пробелов, с расширением.
  if (/\s/.test(t)) return null;
  if (!/^[\w.@-][\w.@/-]*$/.test(t)) return null;
  const base = t.split("/").pop()!;
  const ext = /\.([A-Za-z][A-Za-z0-9]{0,5})$/.exec(base)?.[1];
  if (!ext || /^\d+$/.test(ext)) return null;
  // Голые домены (example.com) — не файлы.
  if (!t.includes("/") && /^(com|org|net|io|ru|dev|app|ai)$/i.test(ext)) return null;
  return t;
}

/** 2 действия / 5 действий / 21 действие … */
function pluralActions(n: number): string {
  const d10 = n % 10;
  const d100 = n % 100;
  if (d10 === 1 && d100 !== 11) return "действие";
  if (d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14)) return "действия";
  return "действий";
}

const NO_SESSIONS: Record<AgentId, string | null> = { claude: null, codex: null };
const NO_CTX: Record<AgentId, { used: number; max: number } | null> = {
  claude: null,
  codex: null,
};
const NO_MODELS: Record<AgentId, { model: string; fallbackFrom?: string }> = {
  claude: { model: "" },
  codex: { model: "" },
};

function ChatTile({
  boardArchiveOpen = false,
  chatId,
  initialProjectPath,
  initialRecordId,
  initialAgent,
  initialApiProfileId,
  initialApiProfileName,
  initialApiProfileModel,
  initialApiProfileEffort,
}: {
  boardArchiveOpen?: boolean;
  chatId?: string;
  initialProjectPath?: string;
  initialRecordId?: string;
  initialAgent?: AgentId;
  initialApiProfileId?: string;
  initialApiProfileName?: string;
  initialApiProfileModel?: string;
  initialApiProfileEffort?: string;
} = {}) {
  const post = useCallback((msg: WebviewToHost) => {
    const scoped = chatId && CHAT_COMMAND_TYPES.has(msg.type)
      ? ({ ...msg, chatId } as WebviewToHost)
      : msg;
    vscode.postMessage(scoped);
  }, [chatId]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [archivedProjects, setArchivedProjects] = useState<ProjectInfo[]>([]);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [draggedProject, setDraggedProject] = useState<string | null>(null);
  const draggedProjectRef = useRef<string | null>(null);
  const [activePath, setActivePath] = useState<string>(initialProjectPath ?? "");
  const [projectSwitching, setProjectSwitching] = useState(false);
  const [agentSwitching, setAgentSwitching] = useState(false);
  const [itemsByProject, setItemsByProject] = useState<Record<string, ChatItem[]>>({});

  // Все рабочие состояния — по проектам: ходы идут параллельно.
  const [busyBy, setBusyBy] = useState<Record<string, boolean>>({});
  const [activityBy, setActivityBy] = useState<Record<string, string | null>>({});
  const [busyStartBy, setBusyStartBy] = useState<Record<string, number>>({});
  const [queueBy, setQueueBy] = useState<Record<string, QueuedSend[]>>({});
  const [sessionsBy, setSessionsBy] = useState<
    Record<string, Record<AgentId, string | null>>
  >({});
  const [ctxBy, setCtxBy] = useState<
    Record<string, Record<AgentId, { used: number; max: number } | null>>
  >({});
  const [modelsBy, setModelsBy] = useState<
    Record<string, Record<AgentId, { model: string; fallbackFrom?: string }>>
  >({});
  const [clock, setClock] = useState(() => Date.now());

  const [safety, setSafety] = useState<
    Record<AgentId, { label: string; dangerous: boolean } | null>
  >({ claude: null, codex: null });
  const [slashCmds, setSlashCmds] = useState<Record<AgentId, SlashCommandInfo[]>>({
    claude: [],
    codex: [],
  });
  const [effortsBy, setEffortsBy] = useState<Record<string, Partial<Record<AgentId, string>>>>({});
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [agent, setAgent] = useState<AgentId>(initialAgent ?? "claude");
  const [apiProviders, setApiProviders] = useState<ApiProviderOption[]>([]);
  const [apiBinding, setApiBinding] = useState<ApiProviderBinding>({
    apiProfileId: initialApiProfileId, apiProfileName: initialApiProfileName, apiProfileModel: initialApiProfileModel,
    apiProfileEffort: initialApiProfileEffort,
  });
  const [apiPicker, setApiPicker] = useState<ApiModelPicker | null>(null);
  const apiDialogRef = useRef<HTMLDialogElement>(null);
  const apiPickerTrigger = useRef<HTMLButtonElement | null>(null);
  const [agentReady, setAgentReady] = useState(initialAgent !== undefined);
  const [draft, setDraft] = useState("");
  // API credentials can fail before the host echoes a prompt. Keep the local
  // draft until that request is accepted or can be returned to its composer.
  const submittedDrafts = useRef(new Map<string, SubmittedApiDraft>());
  const restoreIntoEmptyComposer = useRef<string | undefined>(undefined);
  const [rejectedDrafts, setRejectedDrafts] = useState<(SubmittedApiDraft & { error: string })[]>([]);
  const [sendError, setSendError] = useState("");
  const postPrompt = useCallback(({ sourceDraft, ...message }: Extract<WebviewToHost, { type: "send" | "steer" }> & { sourceDraft?: SubmittedApiDraft }) => {
    if (sourceDraft) submittedDrafts.current.set(sourceDraft.requestId, sourceDraft);
    post(message);
  }, [post]);
  // The ordinary composer stays intact while a sent message has its own draft.
  const [messageEdit, setMessageEdit] = useState<MessageEditDraft | null>(null);
  const messageEditRef = useRef<MessageEditDraft | null>(null);
  const updateMessageEdit = useCallback((value: MessageEditDraft | null) => {
    messageEditRef.current = value;
    setMessageEdit(value);
  }, []);
  useEffect(() => {
    setSendError("");
    const edit = messageEditRef.current;
    if (edit?.phase === "ready" && edit.error) updateMessageEdit({ ...edit, error: undefined });
  }, [apiBinding.apiProfileId, apiBinding.apiProfileModel, updateMessageEdit]);
  const [messageEditError, setMessageEditError] = useState<{ messageId: string; text: string } | null>(null);
  const normalAttachmentDraftRef = useRef(draftId());
  const filePickerTargetRef = useRef<AttachmentTarget | null>(null);
  const imageReplacementRef = useRef<{ target: AttachmentTarget; originalPath: string } | null>(null);
  const imageReplacementInputRef = useRef<HTMLInputElement>(null);
  const [attachmentUploads, setAttachmentUploads] = useState<AttachmentUpload[]>([]);
  const attachmentUploadsRef = useRef<AttachmentUpload[]>([]);
  const updateAttachmentUploads = useCallback((uploads: AttachmentUpload[]) => {
    attachmentUploadsRef.current = uploads;
    setAttachmentUploads(uploads);
  }, []);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [textAttachment, setTextAttachment] = useState<TextAttachmentDraft | null>(null);
  const textAttachmentRef = useRef<TextAttachmentDraft | null>(null);
  const textAttachmentDialogRef = useRef<HTMLDialogElement>(null);
  const textAttachmentButtonRef = useRef<HTMLButtonElement>(null);
  const updateTextAttachment = useCallback((draft: TextAttachmentDraft | null) => {
    textAttachmentRef.current = draft;
    setTextAttachment(draft);
  }, []);
  const finishAttachmentUpload = useCallback((uploadId: string, error?: string) => {
    const upload = attachmentUploadsRef.current.find(entry => entry.id === uploadId);
    if (!upload) return;
    updateAttachmentUploads(attachmentUploadsRef.current.filter(entry => entry.id !== uploadId));
    const edit = messageEditRef.current;
    if (upload.target.editing && edit?.draftId === upload.target.context.draftId) {
      updateMessageEdit({ ...edit, pendingUploads: edit.pendingUploads.filter(id => id !== uploadId),
        ...(error ? { error } : {}) });
    }
    const draft = textAttachmentRef.current;
    if (draft?.id === upload.textDialogId && draft?.uploadId === uploadId) {
      updateTextAttachment(error ? { ...draft, uploadId: undefined, error } : null);
    } else if (error && !upload.target.editing) setAttachmentError(error);
  }, [updateAttachmentUploads, updateMessageEdit, updateTextAttachment]);
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [taskSnapshot, setTaskSnapshot] = useState<TaskSnapshot | null>(null);
  const taskSnapshotRef = useRef<TaskSnapshot | null>(null);
  const updateTaskSnapshot = useCallback((snapshot: TaskSnapshot | null) => {
    taskSnapshotRef.current = snapshot;
    setTaskSnapshot(snapshot);
  }, []);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Что делать с сообщением, отправленным во время хода: сразу / на шаге / после. */
  const [sendMode, setSendMode] = useState<"now" | "next" | "later">(() => {
    try {
      const v = localStorage.getItem("agentHub.sendMode");
      return v === "now" || v === "later" ? v : "next";
    } catch {
      return "next";
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("agentHub.sendMode", sendMode);
    } catch {
      // не запомнится — не страшно
    }
  }, [sendMode]);
  /** Ручная высота поля ввода (px); null — автоподстройка под текст. */
  const [composerHeight, setComposerHeight] = useState<number | null>(() => {
    try {
      const v = Number(localStorage.getItem("agentHub.composerHeight"));
      return v > 0 ? v : null;
    } catch {
      return null;
    }
  });
  /** Развёрнутое поле ввода (большая область для вычитки текста). */
  const [composerExpanded, setComposerExpanded] = useState<boolean>(() => {
    try {
      return localStorage.getItem("agentHub.composerExpanded") === "1";
    } catch {
      return false;
    }
  });
  /** Вложения черновика — свои у каждого проекта: при переключении проекта
   *  они не должны уехать в чужой чат (и в чужую папку). */
  const [pendingBy, setPendingBy] = useState<Record<string, Attachment[]>>({});
  const normalPending = pendingBy[activePath] ?? [];
  const pending = messageEdit ? messageEdit.attachments : normalPending;
  const imageInputError = apiImageInputError(apiBinding.apiProfileId, apiBinding.apiProfileModel, pending.some(file => isImageAttachment(file.path)));
  const apiSendBlocked = !!apiPicker || !!imageInputError;
  const composerDraft = messageEdit ? messageEdit.text : draft;
  const updateComposerDraft = (text: string) => {
    const edit = messageEditRef.current;
    if (edit) {
      if (edit.phase === "ready") updateMessageEdit({ ...edit, text, error: undefined });
    } else {
      restoreIntoEmptyComposer.current = undefined;
      setSendError("");
      setDraft(text);
    }
  };
  const setPending = (fn: (prev: Attachment[]) => Attachment[]) => {
    const edit = messageEditRef.current;
    if (edit) {
      if (edit.phase === "ready") updateMessageEdit({ ...edit, attachments: fn(edit.attachments), error: undefined });
    } else {
      setSendError("");
      setPendingBy((prev) => ({ ...prev, [activePath]: fn(prev[activePath] ?? []) }));
    }
  };
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [form, setForm] = useState<SettingsSnapshot | null>(null);
  const [projectAccessSnapshot, setProjectAccessSnapshot] = useState<ProjectAccessSnapshot | null>(null);
  const [projectAccessTestResult, setProjectAccessTestResult] = useState<ProjectAccessTestResult | null>(null);
  const projectAccessProjectRef = useRef<string | null>(null);
  projectAccessProjectRef.current = settingsOpen && form?.project ? projectKey(form.project) : null;
  const [newPassword, setNewPassword] = useState<string | undefined>(undefined);
  const [serverTest, setServerTest] = useState<ServerTestState>(idleServerTest);
  const serverTestRef = useRef(serverTest);
  const serverDraft: ServerTestDraft | null = settingsOpen && form?.project ? {
    projectPath: projectKey(form.project),
    host: form.project.serverHost ?? "",
    user: form.project.serverUser,
    password: newPassword,
    protocol: form.project.serverProtocol ?? "ssh",
    port: form.project.serverPort,
  } : null;
  const serverDraftRef = useRef(serverDraft);
  serverDraftRef.current = serverDraft;
  const updateServerTest = useCallback((state: ServerTestState) => {
    serverTestRef.current = state;
    setServerTest(state);
  }, []);
  const clearServerTest = useCallback(() => updateServerTest(idleServerTest()), [updateServerTest]);
  const serverDraftKey = serverTestFingerprint(serverDraft);
  const visibleServerTest = reconcileServerTest(serverTest, serverDraft);
  useEffect(() => {
    updateServerTest(reconcileServerTest(serverTestRef.current, serverDraftRef.current));
  }, [serverDraftKey, updateServerTest]);
  const [configJson, setConfigJson] = useState("");
  const [configResult, setConfigResult] = useState<{ ok: boolean; message: string } | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLElement>(null);
  const feedPositionsRef = useRef(new Map<string, { top: number; atBottom: boolean }>());
  const feedPositionRef = useRef<{
    key: string;
    position: { top: number; atBottom: boolean };
    restoring: boolean;
  } | null>(null);
  /** Общий режим автопрокрутки: perProject | allOn | allOff. */
  const [autoScrollMode, setAutoScrollMode] = useState("perProject");
  /** Галочка автопрокрутки — своя у каждого проекта (по умолчанию включена). */
  const [autoScrollBy, setAutoScrollBy] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("agentHub.autoScrollBy") || "{}");
    } catch {
      return {};
    }
  });
  const [atBottom, setAtBottom] = useState(true);
  /** Нижний лист выбора (мобильный клиент): модель / effort / сессия. */
  const [choice, setChoice] = useState<{
    kind: "model" | "effort" | "session";
    agent?: AgentId;
    title: string;
    items: { label: string; detail?: string; value: string; current?: boolean }[];
    step: "pick" | "scope";
    value?: string;
  } | null>(null);

  const activeRef = useRef(activePath);
  activeRef.current = activePath;
  const queueRef = useRef(queueBy);
  queueRef.current = queueBy;
  const busyRef = useRef(busyBy);
  busyRef.current = busyBy;
  /** Прошлые ссылки лент — сохраняем на хост только реально изменившиеся. */
  const prevItemsRef = useRef<Record<string, ChatItem[]>>({});
  /** A tile owns one exact record; project paths alone cannot identify a session. */
  const bindingRef = useRef({ projectPath: initialProjectPath ?? "", recordId: initialRecordId });
  const pendingProjectRef = useRef<string | null>(null);
  const pendingAgentRef = useRef<ProviderSelection | null>(null);
  const pendingSessionRef = useRef<string | null>(null);
  const itemRecordsRef = useRef(new WeakMap<ChatItem[], string>());
  const replaceBinding = useCallback((projectPath: string, recordId: string | undefined) => {
    const previous = bindingRef.current;
    if (previous.projectPath !== projectPath || previous.recordId !== recordId) {
      restoreIntoEmptyComposer.current = undefined;
      setSendError("");
      setApiBinding({});
      setApiPicker(null);
      setChoice(null);
      normalAttachmentDraftRef.current = draftId();
      filePickerTargetRef.current = null;
      imageReplacementRef.current = null;
      updateAttachmentUploads([]);
      updateTextAttachment(null);
      setAttachmentError(null);
      const edit = messageEditRef.current;
      if (edit && (edit.path !== projectPath || edit.sourceRecordId !== recordId)) {
        // A successful native fork is published before its acknowledgement.
        // Hold the submitted draft until that exact save request is acknowledged.
        const awaitingOwnFork = edit.phase === "saving" && edit.path === projectPath && recordId &&
          !pendingProjectRef.current && !pendingSessionRef.current && !pendingAgentRef.current;
        if (!awaitingOwnFork) updateMessageEdit(null);
      }
    }
    bindingRef.current = { projectPath, recordId };
  }, [updateMessageEdit, updateAttachmentUploads, updateTextAttachment]);

  const editMatchesSource = useCallback((edit: MessageEditDraft) => {
    const binding = bindingRef.current;
    const identity = taskSnapshotRef.current?.identity;
    return binding.projectPath === edit.path && binding.recordId === edit.sourceRecordId &&
      (!identity || edit.sourceCreatedAt === undefined || identity.recordId !== edit.sourceRecordId ||
        identity.createdAt === edit.sourceCreatedAt);
  }, []);

  const attachmentTargetCurrent = useCallback((target: AttachmentTarget) => {
    const binding = bindingRef.current;
    if (binding.projectPath !== target.path || activeRef.current !== target.path || binding.recordId !== target.context.recordId ||
        pendingProjectRef.current || pendingAgentRef.current || pendingSessionRef.current) return false;
    if (!target.editing) return target.context.draftId === normalAttachmentDraftRef.current;
    const edit = messageEditRef.current;
    return !!edit && edit.phase === "ready" && edit.draftId === target.context.draftId && editMatchesSource(edit);
  }, [editMatchesSource]);

  const cancelMessageEdit = useCallback((restoreFocus = true) => {
    updateAttachmentUploads(attachmentUploadsRef.current.filter(upload => !upload.target.editing));
    if (textAttachmentRef.current?.target.editing) updateTextAttachment(null);
    updateMessageEdit(null);
    setMessageEditError(null);
    filePickerTargetRef.current = null;
    if (restoreFocus) {
      const trigger = editTriggerRef.current;
      requestAnimationFrame(() => trigger?.isConnected ? trigger.focus() : composerRef.current?.focus());
    }
  }, [updateMessageEdit, updateAttachmentUploads, updateTextAttachment]);

  // Производные значения активного проекта.
  const items = itemsByProject[activePath] ?? [];
  const busy = !!busyBy[activePath];
  const activity = activityBy[activePath] ?? null;
  const sessions = sessionsBy[activePath] ?? NO_SESSIONS;
  const contextUsage = ctxBy[activePath] ?? NO_CTX;
  const models = modelsBy[activePath] ?? NO_MODELS;
  const apiProvider = apiProviders.find(profile => profile.id === apiBinding.apiProfileId);
  const selectedProfileId = pendingAgentRef.current ? pendingAgentRef.current.profileId : apiBinding.apiProfileId;
  const selectedProvider = selectedProfileId ? `api:${selectedProfileId}` : pendingAgentRef.current?.agent ?? agent;
  const efforts = effortsBy[activePath] ?? {};
  const queue = queueBy[activePath] ?? [];
  const editBlocked = busy || agentSwitching || projectSwitching || !agentReady;
  const apiSettingsDisabled = editBlocked || !bindingRef.current.recordId;
  const apiDialogId = `api-model-settings-${chatId ?? "main"}`;
  const invalidManualModel = !!(apiPicker?.manual && apiPicker.value.trim() && !isValidApiModelId(apiPicker.value.trim()));
  const editFormDisabled = !!messageEdit && messageEdit.phase !== "ready";
  const editErrorId = `message-edit-error-${chatId ?? "main"}`;
  const editHintId = `message-edit-hint-${chatId ?? "main"}`;
  const sessionId = sessions[agent];
  const activeProject = projects.find((p) => projectKey(p) === activePath);
  const parallelSourceRecordId = activeProject && !activeProject.archive && agentReady &&
    !projectSwitching && !agentSwitching && messageEdit?.phase !== "saving" &&
    bindingRef.current.projectPath === activePath ? bindingRef.current.recordId : undefined;
  const currentAttachmentUploads = attachmentUploads.filter(upload =>
    upload.target.path === activePath && upload.target.context.draftId ===
      (messageEdit?.draftId ?? normalAttachmentDraftRef.current));
  const elapsed = busy && busyStartBy[activePath]
    ? Math.max(0, Math.floor((clock - busyStartBy[activePath]) / 1000))
    : 0;

  const [openGroups, setOpenGroups] = useState<Record<number, boolean>>({});

  /** Лента для рендера: подряд идущие tool-чипы собраны в группы. */
  const rendered = useMemo<(ChatItem | ToolGroup)[]>(() => {
    const out: (ChatItem | ToolGroup)[] = [];
    for (const it of items) {
      if (it.role === "tool") {
        const last = out[out.length - 1];
        if (last && last.role === "toolGroup") {
          last.tools.push(it);
        } else {
          out.push({ role: "toolGroup", id: it.id, tools: [it] });
        }
      } else {
        out.push(it);
      }
    }
    return out;
  }, [items]);

  const toggleGroup = (id: number) => setOpenGroups((p) => ({ ...p, [id]: !p[id] }));

  /** Проекты с ожидающей карточкой подтверждения/вопроса — метка ⚠️ в списке. */
  const attentionBy = useMemo(() => {
    const m: Record<string, boolean> = {};
    for (const [path, list] of Object.entries(itemsByProject)) {
      m[path] = list.some((it) => it.role === "permission" && it.status === "pending");
    }
    return m;
  }, [itemsByProject]);

  // ---------- Slash-команды в композере ----------
  const slashMatch = /^\/(\S*)$/.exec(composerDraft);
  const slashList = useMemo(() => {
    if (!slashMatch || slashDismissed || messageEdit) return [];
    const prefix = slashMatch[1].toLowerCase();
    return (slashCmds[agent] ?? [])
      .filter((c) => c.name.toLowerCase().startsWith(prefix))
      .slice(0, 12);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerDraft, slashCmds, agent, slashDismissed, messageEdit]);

  const pickSlash = (c: SlashCommandInfo) => {
    updateComposerDraft(`/${c.name} `);
    setSlashIdx(0);
  };

  /** Инлайн-код с путями и не-http ссылки → кликабельные плашки файлов. */
  const mdComponents = useMemo<Components>(() => {
    const open = (p: string) =>
      post({ type: "openFile", path: p, project: activeRef.current });
    return {
      code({ className, children, ...props }) {
        const text =
          typeof children === "string"
            ? children
            : Array.isArray(children) && children.length === 1 && typeof children[0] === "string"
              ? children[0]
              : null;
        if (text && !className && !text.includes("\n")) {
          const p = detectFilePath(text);
          if (p) {
            return (
              <button className="file-chip" title={`Открыть: ${p}`} onClick={() => open(p)}>
                📄 <span className="file-chip-name">{p.split("/").pop() || p}</span>
              </button>
            );
          }
        }
        return (
          <code className={className} {...props}>
            {children}
          </code>
        );
      },
      a({ href, children, ...props }) {
        if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("#")) {
          return (
            <button className="file-chip" title={`Открыть: ${href}`} onClick={() => open(href)}>
              📄 <span className="file-chip-name">{children}</span>
            </button>
          );
        }
        return (
          <a href={href} {...props}>
            {children}
          </a>
        );
      },
    };
  }, []);

  /** Мутация ленты УКАЗАННОГО проекта (события фоновых ходов идут в свои ленты). */
  const mutateItems = useCallback(
    (path: string, updater: (prev: ChatItem[]) => ChatItem[]) => {
      if (!path) return;
      const recordId = bindingRef.current.projectPath === path ? bindingRef.current.recordId : undefined;
      setItemsByProject((prev) => {
        const updated = updater(prev[path] ?? []);
        const ownedRecordId = recordId ?? itemRecordsRef.current.get(prev[path]);
        if (ownedRecordId) itemRecordsRef.current.set(updated, ownedRecordId);
        return { ...prev, [path]: updated };
      });
    },
    [],
  );

  const appendDelta = useCallback(
    (path: string, text: string) => {
      mutateItems(path, (prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === "assistant" && last.streaming) {
          const updated = { ...last, text: last.text + text };
          return [...prev.slice(0, -1), updated];
        }
        return [...prev, { id: nextId++, role: "assistant", text, streaming: true, ts: Date.now() }];
      });
    },
    [mutateItems],
  );

  const finalizeStreaming = useCallback(
    (path: string) => {
      mutateItems(path, (prev) =>
        prev.some((it) => it.role === "assistant" && it.streaming) ? prev.map((it) =>
          it.role === "assistant" && it.streaming ? { ...it, streaming: false } : it,
        ) : prev,
      );
    },
    [mutateItems],
  );

  useEffect(() => {
    const onMessage = (e: MessageEvent<HostToWebview>) => {
      const msg = e.data;
      const eventChatId = "chatId" in msg ? msg.chatId : undefined;
      if (eventChatId && eventChatId !== chatId) return;
      if (chatId && CHAT_EVENT_TYPES.has(msg.type) && !eventChatId) return;
      // Адресат события: свой проект или активный, если метки нет.
      const p = ("path" in msg && msg.path) || activeRef.current;
      let upload: AttachmentUpload | undefined;
      if ((msg.type === "attachmentAdded" || msg.type === "error") && msg.draftContext?.uploadId) {
        const { uploadId, draftId, recordId } = msg.draftContext;
        upload = attachmentUploadsRef.current.find(entry => entry.id === uploadId && entry.target.path === p &&
          entry.target.context.draftId === draftId && entry.target.context.recordId === recordId);
        if (!upload) return;
        if (!attachmentTargetCurrent(upload.target)) {
          finishAttachmentUpload(upload.id);
          return;
        }
      }
      switch (msg.type) {
        case "apiProviders":
          setApiProviders(msg.profiles);
          break;
        case "apiModelOptions":
          setApiPicker(picker => {
            if (!picker || picker.values || msg.requestId !== picker.requestId || !sameApiSetting(picker.target, msg)) return picker;
            const values = msg.values.filter(Boolean);
            const manual = msg.action === "model" && (!values.length || (!!msg.current && !values.includes(msg.current)));
            return { ...picker, values, manual, notice: msg.notice, error: msg.error, value: msg.current };
          });
          break;
        case "apiModelSettingSaved":
          setApiPicker(picker => {
            if (!picker?.saveRequestId || msg.requestId !== picker.saveRequestId || !sameApiSetting(picker.target, msg)) return picker;
            return msg.ok ? null : { ...picker, saveRequestId: undefined, saveError: msg.error || "Не удалось сохранить настройку API." };
          });
          break;
        case "chatProjectRejected": {
          if (!chatId || (pendingProjectRef.current && pendingProjectRef.current !== msg.requestedProjectPath)) break;
          if (!pendingProjectRef.current && bindingRef.current.projectPath !== msg.projectPath) break;
          replaceBinding(msg.projectPath, msg.recordId);
          pendingProjectRef.current = null;
          setProjectSwitching(false);
          activeRef.current = msg.projectPath;
          setActivePath(msg.projectPath);
          setAgent(msg.agent);
          if (!pendingSessionRef.current) setAgentReady(true);
          mutateItems(msg.projectPath, (items) => [...items, { id: nextId++, role: "error", text: msg.message }]);
          break;
        }
        case "multiState": {
          if (!chatId) break;
          const slot = msg.chats.find((entry) => entry.chatId === chatId);
          if (!slot || (pendingProjectRef.current && slot.projectPath !== pendingProjectRef.current)) break;
          if (slot.projectPath !== bindingRef.current.projectPath || slot.recordId !== bindingRef.current.recordId) updateTaskSnapshot(null);
          replaceBinding(slot.projectPath, slot.recordId);
          pendingProjectRef.current = null;
          setProjectSwitching(false);
          activeRef.current = slot.projectPath;
          setActivePath(slot.projectPath);
          setApiBinding({ apiProfileId: slot.apiProfileId, apiProfileName: slot.apiProfileName,
            apiProfileModel: slot.apiProfileModel, apiProfileEffort: slot.apiProfileEffort });
          const pending = pendingAgentRef.current;
          if (!pending || (pending.profileId === undefined && pending.agent === slot.agent && !slot.apiProfileId)) {
            pendingAgentRef.current = null;
            setAgentSwitching(false);
            setAgent(slot.agent);
            if (!pendingSessionRef.current) setAgentReady(true);
          }
          break;
        }
        case "busy":
          setBusyBy((prev) => ({ ...prev, [p]: msg.value }));
          if (msg.value) {
            setBusyStartBy((prev) => ({ ...prev, [p]: Date.now() }));
          } else {
            setActivityBy((prev) => ({ ...prev, [p]: null }));
            finalizeStreaming(p);
            // Очередь «вдогонку» этого проекта: следующий промпт уходит сам.
            const q = queueRef.current[p] ?? [];
            if (q.length > 0) {
              const [next, ...rest] = q;
              setQueueBy((prev) => ({ ...prev, [p]: rest }));
              setTimeout(() => postPrompt(next), 60);
            }
          }
          break;
        case "activity":
          setActivityBy((prev) => ({ ...prev, [p]: msg.label }));
          break;
        case "projects": {
          setProjects(msg.projects);
          setArchivedProjects(msg.archivedProjects ?? []);
          if (!chatId || (msg.chatId === chatId &&
              msg.activePath === bindingRef.current.projectPath &&
              (!pendingProjectRef.current || msg.activePath === pendingProjectRef.current))) {
            if (msg.activePath !== activeRef.current) {
              clearServerTest();
              updateTaskSnapshot(null);
              if (!chatId) {
                replaceBinding(msg.activePath, undefined);
                pendingAgentRef.current = null;
                pendingSessionRef.current = null;
                setAgentSwitching(false);
                setAgentReady(false);
              }
            }
            activeRef.current = msg.activePath;
            setActivePath(msg.activePath);
          }
          // Чистим состояние удалённых проектов, чтобы их ленты/очереди
          // не жили вечно и не пересоздавали записи на хосте.
          const known = new Set(msg.projects.map(projectKey));
          const prune = <T,>(rec: Record<string, T>): Record<string, T> => {
            const out: Record<string, T> = {};
            for (const [k, v] of Object.entries(rec)) if (known.has(k)) out[k] = v;
            return out;
          };
          setItemsByProject(prune);
          setQueueBy(prune);
          setBusyBy(prune);
          setActivityBy(prune);
          setBusyStartBy(prune);
          setSessionsBy(prune);
          setCtxBy(prune);
          setModelsBy(prune);
          setEffortsBy(prune);
          break;
        }
        case "taskState": {
          if (p !== activeRef.current) break;
          if (msg.identity && (!isTaskIdentity(msg.identity) || msg.identity.projectKey !== p ||
              (bindingRef.current.recordId && msg.identity.recordId !== bindingRef.current.recordId))) break;
          const previous = taskSnapshotRef.current;
          if (previous?.identity && msg.identity && previous.identity.recordId === msg.identity.recordId &&
              (msg.identity.createdAt < previous.identity.createdAt ||
                (msg.identity.createdAt === previous.identity.createdAt && msg.revision < previous.revision))) break;
          const edit = messageEditRef.current;
          if (edit?.sourceCreatedAt !== undefined && msg.identity?.recordId === edit.sourceRecordId &&
              msg.identity.createdAt !== edit.sourceCreatedAt) updateMessageEdit(null);
          updateTaskSnapshot(msg);
          break;
        }
        case "transcript": {
          if (chatId && (msg.path !== bindingRef.current.projectPath ||
              msg.recordId !== bindingRef.current.recordId ||
              (pendingProjectRef.current && msg.path !== pendingProjectRef.current))) break;
          if (!chatId && msg.path === bindingRef.current.projectPath && msg.recordId &&
              bindingRef.current.recordId && msg.recordId !== bindingRef.current.recordId) break;
          const restored = msg.items as ChatItem[];
          const maxId = restored.reduce((m, it) => Math.max(m, it?.id ?? 0), 0);
          if (maxId >= nextId) nextId = maxId + 1;
          setItemsByProject((prev) => {
            // Only the current record's live feed can be newer than hydration.
            // A busy native fork must replace the source record's remaining turns.
            if (busyRef.current[msg.path] && (prev[msg.path]?.length ?? 0) > 0 &&
                itemRecordsRef.current.get(prev[msg.path]) === msg.recordId) {
              return prev;
            }
            // IPC creates a fresh array, but hydration is already persisted by the host.
            prevItemsRef.current[msg.path] = restored;
            if (msg.recordId) itemRecordsRef.current.set(restored, msg.recordId);
            return { ...prev, [msg.path]: restored };
          });
          break;
        }
        case "sessionInfo":
          setSessionsBy((prev) => ({
            ...prev,
            [p]: { ...(prev[p] ?? NO_SESSIONS), [msg.agent]: msg.sessionId },
          }));
          break;
        case "contextUsage":
          setCtxBy((prev) => ({
            ...prev,
            [p]: {
              ...(prev[p] ?? NO_CTX),
              [msg.agent]: msg.max > 0 ? { used: msg.used, max: msg.max } : null,
            },
          }));
          break;
        case "modelInfo":
          if (msg.recordId && p === bindingRef.current.projectPath && bindingRef.current.recordId &&
              msg.recordId !== bindingRef.current.recordId) break;
          setModelsBy((prev) => ({
            ...prev,
            [p]: {
              ...(prev[p] ?? NO_MODELS),
              [msg.agent]: { model: msg.model, fallbackFrom: msg.fallbackFrom },
            },
          }));
          break;
        case "safetyInfo":
          setSafety((prev) => ({
            ...prev,
            [msg.agent]: { label: msg.label, dangerous: msg.dangerous },
          }));
          break;
        case "slashCommands":
          setSlashCmds((prev) => ({ ...prev, [msg.agent]: msg.commands }));
          break;
        case "agentInfo": {
          if (p !== activeRef.current) break;
          if (msg.contextRequestId ? pendingSessionRef.current !== msg.contextRequestId : pendingSessionRef.current) break;
          const pending = pendingAgentRef.current;
          if (pending && (msg.requestedApiProfileId !== pending.profileId ||
              (msg.requestedAgent ?? msg.agent) !== pending.agent)) break;
          const recordChanged = !!msg.recordId && bindingRef.current.recordId !== msg.recordId;
          // Board snapshots own tile navigation. A requested API switch can bind a
          // fresh record before its board snapshot and transcript arrive.
          if (chatId && recordChanged && !(pending && msg.requestedApiProfileId !== undefined)) break;
          if (msg.recordId) {
            if (recordChanged) updateTaskSnapshot(null);
            replaceBinding(p, msg.recordId);
          }
          if (msg.apiProfileId) {
            setApiBinding({ apiProfileId: msg.apiProfileId, apiProfileName: msg.apiProfileName,
              apiProfileModel: msg.apiProfileModel, apiProfileEffort: msg.apiProfileEffort });
          } else if (msg.requestedApiProfileId !== undefined || msg.agent !== "codex") {
            setApiBinding({});
          }
          pendingAgentRef.current = null;
          pendingSessionRef.current = null;
          setAgentSwitching(false);
          setAgentReady(true);
          setAgent(msg.agent);
          // Earlier hydration was rejected while this session request was pending.
          if (recordChanged && (msg.contextRequestId || msg.requestedApiProfileId !== undefined)) post({ type: "ready" });
          if (msg.error) mutateItems(p, (items) => [...items, { id: nextId++, role: "error", text: msg.error! }]);
          break;
        }
        case "effortInfo":
          if (msg.recordId && (chatId || p === bindingRef.current.projectPath) &&
              bindingRef.current.recordId && msg.recordId !== bindingRef.current.recordId) break;
          if (msg.agent === "codex" && msg.path === bindingRef.current.projectPath && msg.recordId &&
              msg.recordId === bindingRef.current.recordId) {
            setApiBinding(prev => prev.apiProfileId ? { ...prev, apiProfileEffort: msg.effort } : prev);
          }
          setEffortsBy((prev) => ({ ...prev, [p]: { ...prev[p], [msg.agent]: msg.effort } }));
          break;
        case "autoScrollMode":
          setAutoScrollMode(msg.mode);
          break;
        case "draftHandled":
          // Доступы из черновика сохранены хостом — очищаем поле ввода.
          if (!msg.path || msg.path === activeRef.current) setDraft("");
          break;
        case "choices":
          setChoice({ kind: msg.kind, agent: msg.agent, title: msg.title, items: msg.items, step: "pick" });
          break;
        case "settings":
          setForm(msg.settings);
          setNewPassword(undefined);
          clearServerTest();
          break;
        case "projectAccesses":
          if (!REMOTE && msg.projectPath === projectAccessProjectRef.current) setProjectAccessSnapshot(msg);
          break;
        case "projectAccessTestResult":
          if (!REMOTE && msg.projectPath === projectAccessProjectRef.current) setProjectAccessTestResult(msg);
          break;
        case "serverTestResult":
          updateServerTest(finishServerTest(serverTestRef.current, msg, serverDraftRef.current));
          break;
        case "configJson":
          setConfigJson(msg.json);
          break;
        case "configJsonResult":
          setConfigResult({ ok: msg.ok, message: msg.message });
          break;
        case "openSettingsScreen":
          setSettingsOpen(true);
          break;
        case "messageEditPrepared": {
          const edit = messageEditRef.current;
          if (!edit || edit.phase !== "preparing" || edit.prepareRequestId !== msg.requestId ||
              edit.messageId !== msg.messageId || edit.sourceRecordId !== msg.sourceRecordId ||
              edit.path !== p || !editMatchesSource(edit)) break;
          if (msg.error || msg.text === undefined || !msg.agent) {
            const error = msg.error || "Не удалось загрузить исходное сообщение.";
            updateMessageEdit({ ...edit, phase: "prepare-error", error });
            setMessageEditError({ messageId: edit.messageId, text: error });
          } else {
            updateMessageEdit({ ...edit, phase: "ready", agent: msg.agent, text: msg.text,
              attachments: msg.attachments ?? [], missingAttachments: msg.missingAttachments ?? [], error: undefined });
            requestAnimationFrame(() => composerRef.current?.focus());
          }
          break;
        }
        case "editMessageResult": {
          const edit = messageEditRef.current;
          if (!edit || edit.phase !== "saving" || edit.saveRequestId !== msg.requestId ||
              edit.sourceRecordId !== msg.sourceRecordId || edit.path !== p) break;
          const binding = bindingRef.current;
          if (binding.projectPath !== edit.path || pendingProjectRef.current || pendingSessionRef.current || pendingAgentRef.current) break;
          if (binding.recordId !== edit.sourceRecordId && binding.recordId !== msg.recordId) {
            // The tentative rebind belonged to a different session, not this fork.
            updateMessageEdit(null);
            break;
          }
          if (!msg.ok) {
            updateMessageEdit({ ...edit, phase: "ready", saveRequestId: undefined,
              error: msg.error || "Не удалось сохранить изменения. Попробуйте ещё раз." });
          } else if (msg.recordId) {
            updateMessageEdit(null);
            filePickerTargetRef.current = null;
            // Fallback for a result arriving before the binding/hydration broadcast.
            if (binding.recordId !== msg.recordId) {
              replaceBinding(edit.path, msg.recordId);
              updateTaskSnapshot(null);
              post({ type: "ready" });
            }
            setAgentReady(true);
            requestAnimationFrame(() => composerRef.current?.focus());
          }
          break;
        }
        case "attachmentAdded": {
          const target = msg.path ?? activeRef.current;
          const context = msg.draftContext;
          if (context) {
            const edit = messageEditRef.current;
            if (edit && context.draftId === edit.draftId) {
              if (edit.phase !== "ready" || context.recordId !== edit.sourceRecordId ||
                  target !== edit.path || !editMatchesSource(edit)) break;
              if (upload?.originalPath && (!msg.files[0] || !isImageAttachment(msg.files[0].path))) {
                finishAttachmentUpload(upload.id, "Для замены выберите изображение PNG, JPEG, GIF, WebP или BMP.");
                break;
              }
              updateMessageEdit({ ...edit, text: appendFilePaths(edit.text, msg.textPaths ?? []),
                attachments: addUploadedFiles(edit.attachments, msg.files, upload?.originalPath),
                error: undefined,
                missingAttachments: edit.missingAttachments.filter((name) => !msg.files.some((file) => file.name === name)),
                pendingUploads: edit.pendingUploads.filter((uploadId) => uploadId !== context.uploadId) });
              if (upload) finishAttachmentUpload(upload.id);
              break;
            }
            if (context.draftId !== normalAttachmentDraftRef.current || target !== activeRef.current ||
                context.recordId !== bindingRef.current.recordId) break;
          } else if (messageEditRef.current || target !== activeRef.current) break;
          if (upload?.originalPath && (!msg.files[0] || !isImageAttachment(msg.files[0].path))) {
            finishAttachmentUpload(upload.id, "Для замены выберите изображение PNG, JPEG, GIF, WebP или BMP.");
            break;
          }
          restoreIntoEmptyComposer.current = undefined;
          setSendError("");
          if (msg.textPaths?.length && context) {
            const paths = msg.textPaths;
            setDraft(current => appendFilePaths(current, paths));
          }
          if (msg.files.length) setPendingBy((prev) => {
            const cur = prev[target] ?? [];
            return {
              ...prev,
              [target]: addUploadedFiles(cur, msg.files, upload?.originalPath),
            };
          });
          if (upload) finishAttachmentUpload(upload.id);
          break;
        }
        case "sendRejected": {
          const original = submittedDrafts.current.get(msg.requestId);
          if (!original || original.path !== msg.path || original.recordId !== msg.recordId) break;
          submittedDrafts.current.delete(msg.requestId);
          if (restoreIntoEmptyComposer.current === msg.requestId && !messageEditRef.current &&
              bindingRef.current.projectPath === msg.path && bindingRef.current.recordId === msg.recordId &&
              activeRef.current === msg.path && !pendingProjectRef.current && !pendingAgentRef.current && !pendingSessionRef.current) {
            restoreIntoEmptyComposer.current = undefined;
            setDraft(original.text);
            setPendingBy(prev => ({ ...prev, [msg.path]: original.attachments }));
            setSendError(msg.error);
          } else {
            setRejectedDrafts(prev => [...prev, { ...original, error: msg.error }]);
          }
          break;
        }
        case "userMessage": {
          const original = msg.requestId && submittedDrafts.current.get(msg.requestId);
          if (original && original.path === p && original.recordId === msg.recordId) {
            submittedDrafts.current.delete(original.requestId);
          }
          if (msg.recordId && p === bindingRef.current.projectPath &&
              msg.recordId !== bindingRef.current.recordId) break;
          finalizeStreaming(p);
          mutateItems(p, (x) => [
            ...x,
            {
              id: nextId++,
              role: "user",
              text: msg.text,
              ts: Date.now(),
              ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
              ...(msg.sentMessage ? { sentMessage: msg.sentMessage } : {}),
            },
          ]);
          break;
        }
        case "textDelta":
          appendDelta(p, msg.text);
          break;
        case "assistantText":
          finalizeStreaming(p);
          mutateItems(p, (x) => [...x, { id: nextId++, role: "assistant", text: msg.text, ts: Date.now() }]);
          break;
        case "toolUse":
          finalizeStreaming(p);
          mutateItems(p, (x) => [
            ...x,
            { id: nextId++, role: "tool", toolName: msg.toolName, summary: msg.summary },
          ]);
          break;
        case "turnResult":
          finalizeStreaming(p);
          mutateItems(p, (x) => [
            ...x,
            {
              id: nextId++,
              role: "meta",
              ok: msg.ok,
              costUsd: msg.costUsd,
              durationMs: msg.durationMs,
              numTurns: msg.numTurns,
            },
          ]);
          break;
        case "info":
          mutateItems(p, (x) => [...x, { id: nextId++, role: "info", text: msg.text }]);
          break;
        case "error": {
          const context = msg.draftContext;
          if (context) {
            const edit = messageEditRef.current;
            if (edit && context.draftId === edit.draftId) {
              if (edit.phase !== "ready" || context.recordId !== edit.sourceRecordId ||
                  p !== edit.path || !editMatchesSource(edit) ||
                  (context.uploadId && !edit.pendingUploads.includes(context.uploadId))) break;
              updateMessageEdit({ ...edit,
                pendingUploads: edit.pendingUploads.filter((uploadId) => uploadId !== context.uploadId),
                error: msg.message });
              if (upload) finishAttachmentUpload(upload.id, msg.message);
              break;
            }
            if (context.draftId !== normalAttachmentDraftRef.current || p !== activeRef.current ||
                context.recordId !== bindingRef.current.recordId) break;
            if (upload) {
              finishAttachmentUpload(upload.id, msg.message);
              break;
            }
          }
          finalizeStreaming(p);
          mutateItems(p, (x) => [...x, { id: nextId++, role: "error", text: msg.message }]);
          break;
        }
        case "reset":
          mutateItems(p, () => []);
          setQueueBy((prev) => ({ ...prev, [p]: [] }));
          break;
        case "permissionRequest":
          finalizeStreaming(p);
          mutateItems(p, (x) => [
            ...x,
            {
              id: nextId++,
              role: "permission",
              requestId: msg.requestId,
              toolName: msg.toolName,
              inputPreview: msg.inputPreview,
              status: "pending",
              kind: msg.kind,
              question: msg.question,
              options: msg.options,
            },
          ]);
          break;
        case "permissionResolved":
          mutateItems(p, (x) =>
            x.map((it) =>
              it.role === "permission" && it.requestId === msg.requestId && it.status === "pending"
                ? { ...it, status: msg.allow ? "allowed" : "denied" }
                : it,
            ),
          );
          break;
      }
    };
    window.addEventListener("message", onMessage);
    post({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, [appendDelta, finalizeStreaming, mutateItems, clearServerTest, updateServerTest, postPrompt,
    updateTaskSnapshot, post, chatId, replaceBinding, updateMessageEdit, editMatchesSource, attachmentTargetCurrent, finishAttachmentUpload]);

  // Ленты сохраняются на хосте; шлём ТОЛЬКО изменившиеся (по ссылке) —
  // иначе фоновый стрим мог бы перезаписать только что переключённую сессию
  // другого проекта устаревшей копией (баг из ревью).
  useEffect(() => {
    for (const [path, projItems] of Object.entries(itemsByProject)) {
      if (prevItemsRef.current[path] !== projItems) {
        const binding = bindingRef.current;
        const recordId = itemRecordsRef.current.get(projItems);
        if (!recordId || (path === binding.projectPath && recordId !== binding.recordId)) continue;
        if (chatId && (path !== binding.projectPath || !recordId || recordId !== binding.recordId)) continue;
        post({ type: "saveTranscript", path, items: projItems, recordId });
      }
    }
    prevItemsRef.current = itemsByProject;
  }, [itemsByProject, post, chatId]);

  // Секундомер виден только у активного проекта — и тикаем только для него,
  // чтобы фоновый ход не перерисовывал ленту каждую секунду.
  useEffect(() => {
    if (!busyBy[activePath]) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [busyBy, activePath]);

  const autoScrollForced = autoScrollMode !== "perProject";
  const autoScrollOn =
    autoScrollMode === "allOn"
      ? true
      : autoScrollMode === "allOff"
        ? false
        : (autoScrollBy[activePath] ?? true);

  // A menu replaces the feed DOM. Keep the reader's position in the tile, scoped
  // to the exact conversation, rather than inheriting another project's offset.
  const feedPositionKey = JSON.stringify([chatId, activePath, bindingRef.current.recordId]);
  const attachFeed = useCallback((element: HTMLElement | null) => {
    const previous = feedRef.current;
    const state = feedPositionRef.current;
    if (previous && state) {
      if (!state.restoring) state.position.top = previous.scrollTop;
      feedPositionsRef.current.set(state.key, { ...state.position });
    }
    feedRef.current = element;
    feedPositionRef.current = element ? {
      key: feedPositionKey,
      position: { ...(feedPositionsRef.current.get(feedPositionKey) ?? { top: 0, atBottom: true }) },
      restoring: true,
    } : null;
  }, [feedPositionKey]);

  useEffect(() => {
    try {
      localStorage.setItem("agentHub.autoScrollBy", JSON.stringify(autoScrollBy));
    } catch {
      // хранилище недоступно — галочка просто не запомнится
    }
  }, [autoScrollBy]);

  /** Внизу ли лента (с запасом 60px) — для показа кнопки «к последнему». */
  const updateAtBottom = () => {
    const el = feedRef.current;
    const state = feedPositionRef.current;
    if (!el || !state) return;
    // A programmatic scroll event can arrive after the next content layout.
    // Its unchanged target does not represent a new reading position or intent.
    const clampedTop = Math.max(0, Math.min(state.position.top, el.scrollHeight - el.clientHeight));
    if (Math.abs(el.scrollTop - clampedTop) < 1) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    state.position = { top: el.scrollTop, atBottom };
    state.restoring = false;
    feedPositionsRef.current.set(state.key, { ...state.position });
    setAtBottom(atBottom);
  };

  const scrollFeedToBottom = useCallback(() => {
    const feed = feedRef.current;
    const state = feedPositionRef.current;
    if (feed && state) {
      state.position = { top: Math.max(0, feed.scrollHeight - feed.clientHeight), atBottom: true };
      state.restoring = false;
    }
    // An animated jump emits intermediate scroll positions that look like
    // reader intent; a concurrent streaming update could stop it halfway.
    if (feed) feed.scrollTop = feed.scrollHeight;
  }, []);

  useEffect(() => {
    const feed = feedRef.current;
    const state = feedPositionRef.current;
    if (!feed || !state || state.key !== feedPositionKey) return;
    const restore = () => {
      if (feedRef.current !== feed || feedPositionRef.current !== state) return;
      const followBottom = autoScrollOn && state.position.atBottom;
      feed.scrollTop = followBottom ? feed.scrollHeight : state.position.top;
      state.restoring = !followBottom && feed.scrollTop + 1 < state.position.top;
      if (followBottom) state.position.top = feed.scrollTop;
      setAtBottom(feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60);
    };
    restore();
    const frame = requestAnimationFrame(restore);
    // Markdown, images and a previously hidden tile can acquire their final
    // height after the first commit. Reapply the saved target as layout settles.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(restore);
    observer?.observe(feed);
    for (const child of feed.children) observer?.observe(child);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [items, activity, autoScrollOn, feedPositionKey, settingsOpen, archiveOpen]);

  const answerPermission = (requestId: string, allow: boolean, answer?: string) => {
    // Карточка может лежать в любой ленте — обновляем во всех проектах.
    setItemsByProject((prev) => {
      const next: typeof prev = {};
      for (const [path, list] of Object.entries(prev)) {
        const updated: ChatItem[] = list.map((it) =>
          it.role === "permission" && it.requestId === requestId && it.status === "pending"
            ? { ...it, status: allow ? "allowed" : "denied", ...(answer ? { answerText: answer } : {}) }
            : it,
        );
        const recordId = itemRecordsRef.current.get(list);
        if (recordId) itemRecordsRef.current.set(updated, recordId);
        next[path] = updated;
      }
      return next;
    });
    post({ type: "permission", requestId, allow, answer });
  };

  // Высота поля ввода: развёрнуто — из CSS; ручная — как потянули; иначе —
  // автоподстройка под текст (до половины окна), чтобы написанное было видно.
  useEffect(() => {
    const ta = composerRef.current;
    if (!ta) return;
    if (composerExpanded) {
      ta.style.height = "";
      return;
    }
    if (composerHeight) {
      ta.style.height = `${composerHeight}px`;
      return;
    }
    ta.style.height = "auto";
    const max = Math.max(120, Math.floor(window.innerHeight * 0.5));
    ta.style.height = `${Math.min(ta.scrollHeight + 2, max)}px`;
  }, [composerDraft, composerHeight, composerExpanded, activePath]);

  useEffect(() => {
    try {
      if (composerHeight) localStorage.setItem("agentHub.composerHeight", String(composerHeight));
      else localStorage.removeItem("agentHub.composerHeight");
      localStorage.setItem("agentHub.composerExpanded", composerExpanded ? "1" : "0");
    } catch {
      // хранилище недоступно — высота просто не запомнится
    }
  }, [composerHeight, composerExpanded]);

  /** Перетаскивание разделителя над полем ввода — ручная высота. */
  const startComposerResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const ta = composerRef.current;
    if (!ta) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = ta.getBoundingClientRect().height;
    const maxH = Math.floor(window.innerHeight * 0.85);
    const onMove = (ev: PointerEvent) => {
      const h = Math.round(Math.min(maxH, Math.max(54, startH + (startY - ev.clientY))));
      setComposerExpanded(false);
      setComposerHeight(h);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("resizing-composer");
    };
    document.body.classList.add("resizing-composer");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const requestMessageEdit = (edit: MessageEditDraft) => {
    const requestId = draftId();
    const preparing = { ...edit, prepareRequestId: requestId, phase: "preparing" as const, error: undefined };
    updateMessageEdit(preparing);
    setMessageEditError(null);
    post({ type: "prepareMessageEdit", requestId, recordId: edit.sourceRecordId,
      messageId: edit.messageId, path: edit.path });
  };

  const beginMessageEdit = (item: Extract<ChatItem, { role: "user" | "assistant" }>, trigger: HTMLButtonElement) => {
    const sent = item.sentMessage;
    const binding = bindingRef.current;
    if (!sent || sent.editUnavailableReason || !binding.recordId || busy || !agentReady || agentSwitching ||
        pendingProjectRef.current || pendingAgentRef.current || pendingSessionRef.current || messageEditRef.current) return;
    editTriggerRef.current = trigger;
    const identity = taskSnapshotRef.current?.identity;
    requestMessageEdit({ draftId: draftId(), prepareRequestId: "", path: activePath,
      sourceRecordId: binding.recordId,
      ...(identity?.recordId === binding.recordId ? { sourceCreatedAt: identity.createdAt } : {}),
      messageId: sent.messageId, agent: sent.agent, text: "", attachments: [], missingAttachments: [],
      pendingUploads: [], phase: "preparing" });
  };

  const send = () => {
    if (apiSendBlocked) return;
    const edit = messageEditRef.current;
    if (edit) {
      if (edit.phase !== "ready" || !editMatchesSource(edit) || busyRef.current[edit.path] || !agentReady ||
          pendingProjectRef.current || pendingAgentRef.current || pendingSessionRef.current ||
          edit.missingAttachments.length || edit.pendingUploads.length || (!edit.text.trim() && !edit.attachments.length)) return;
      const requestId = draftId();
      updateMessageEdit({ ...edit, phase: "saving", saveRequestId: requestId, error: undefined });
      post({ type: "editMessage", requestId, recordId: edit.sourceRecordId, messageId: edit.messageId,
        text: edit.text, attachments: edit.attachments, path: edit.path });
      return;
    }
    if (pendingProjectRef.current || pendingAgentRef.current || pendingSessionRef.current || !agentReady) return;
    if (attachmentUploadsRef.current.some(upload => !upload.target.editing &&
        upload.target.context.draftId === normalAttachmentDraftRef.current)) return;
    const text = draft.trim();
    if (!text && pending.length === 0) return;
    const finalText = text || "Посмотри приложенные файлы.";
    const attachments = pending;
    const path = activePath;
    const recordId = bindingRef.current.recordId;
    const sourceDraft = apiBinding.apiProfileId && recordId
      ? { requestId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"), path, recordId, text: draft, attachments }
      : undefined;
    const prompt = { text: finalText, attachments, path, agent,
      recordId, apiProfileId: apiBinding.apiProfileId ?? null,
      ...(sourceDraft && { requestId: sourceDraft.requestId, sourceDraft }) };
    restoreIntoEmptyComposer.current = sourceDraft?.requestId;
    setSendError("");
    setDraft("");
    normalAttachmentDraftRef.current = draftId();
    setPendingBy((prev) => ({ ...prev, [path]: [] }));
    if (busyBy[path] && sendMode !== "later") {
      // Корректировка на лету: сообщение уходит в идущий ход.
      postPrompt({ type: "steer", mode: sendMode, ...prompt });
      return;
    }
    if (busyBy[path]) {
      // Режим «после хода»: в очередь проекта; уйдёт сам после ответа.
      setQueueBy((prev) => ({
        ...prev,
        [path]: [...(prev[path] ?? []), { type: "send", ...prompt }],
      }));
      return;
    }
    postPrompt({ type: "send", ...prompt });
  };

  const captureAttachmentTarget = (): AttachmentTarget | null => {
    if (pendingProjectRef.current || pendingAgentRef.current || pendingSessionRef.current || !agentReady) return null;
    const edit = messageEditRef.current;
    if (edit) {
      if (edit.phase !== "ready" || busyRef.current[edit.path] || !editMatchesSource(edit)) return null;
      return { path: edit.path, context: { draftId: edit.draftId, recordId: edit.sourceRecordId }, editing: true };
    }
    const binding = bindingRef.current;
    if (!binding.recordId) return null;
    restoreIntoEmptyComposer.current = undefined;
    return { path: binding.projectPath,
      context: { draftId: normalAttachmentDraftRef.current, recordId: binding.recordId }, editing: false };
  };

  const beginAttachmentUpload = (target: AttachmentTarget, options: Pick<AttachmentUpload, "originalPath" | "textDialogId"> = {}) => {
    const uploadId = draftId();
    const context = { ...target.context, uploadId };
    updateAttachmentUploads([...attachmentUploadsRef.current, { id: uploadId, target: { ...target, context }, ...options }]);
    setAttachmentError(null);
    const dialog = textAttachmentRef.current;
    if (options.textDialogId && dialog?.id === options.textDialogId) updateTextAttachment({ ...dialog, uploadId, error: undefined });
    const edit = messageEditRef.current;
    if (target.editing && edit) updateMessageEdit({ ...edit, pendingUploads: [...edit.pendingUploads, uploadId], error: undefined });
    return context;
  };

  const pickDesktopFiles = (target: AttachmentTarget, pathNames?: string[]) => {
    const draftContext = beginAttachmentUpload(target);
    post({ type: "pickAttachment", path: target.path, draftContext, ...(pathNames && { asPaths: true, pathNames }) });
  };

  const ingestFiles = (files: FileList | File[], capturedTarget = captureAttachmentTarget(),
    options: Pick<AttachmentUpload, "originalPath" | "textDialogId"> = {}) => {
    if (!capturedTarget || !attachmentTargetCurrent(capturedTarget)) return;
    const target = capturedTarget;
    const reportError = (error: string) => {
      const dialog = textAttachmentRef.current;
      if (options.textDialogId && dialog?.id === options.textDialogId) updateTextAttachment({ ...dialog, error });
      else if (target.editing && messageEditRef.current) updateMessageEdit({ ...messageEditRef.current, error });
      else setAttachmentError(error);
    };
    for (const file of Array.from(files)) {
      if (options.originalPath && !isImageAttachment(file.name)) {
        reportError("Для замены выберите изображение PNG, JPEG, GIF, WebP или BMP.");
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        reportError(`«${file.name}» больше 20 МБ. Уменьшите размер вложения.`);
        continue;
      }
      if (options.originalPath && attachmentUploadsRef.current.some(upload =>
        upload.originalPath === options.originalPath && upload.target.context.draftId === target.context.draftId)) return;
      const name = file.name || "screenshot.png";
      const draftContext = beginAttachmentUpload(target, options);
      const { uploadId } = draftContext;
      const reader = new FileReader();
      reader.onload = () => {
        if (!attachmentTargetCurrent(target)) {
          finishAttachmentUpload(uploadId);
          return;
        }
        if (!attachmentUploadsRef.current.some(upload => upload.id === uploadId)) return;
        const dataUrl = reader.result as string;
        const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
        post({
          type: "saveAttachment",
          name,
          dataBase64: base64,
          path: target.path,
          draftContext,
        });
      };
      reader.onerror = () => {
        finishAttachmentUpload(uploadId, attachmentTargetCurrent(target) ? `Не удалось прочитать «${name}». Прикрепите файл ещё раз.` : undefined);
      };
      reader.onabort = reader.onerror;
      try { reader.readAsDataURL(file); }
      catch { finishAttachmentUpload(uploadId, `Не удалось прочитать «${name}». Прикрепите файл ещё раз.`); }
    }
  };

  const acceptFileDrag = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasFileDropType(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
  };

  const dropComposerFiles = (event: ReactDragEvent<HTMLElement>) => {
    const transfer = event.dataTransfer;
    if (!transfer.files.length && !hasFileDropType(transfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const target = captureAttachmentTarget();
    if (!target) return;
    if (REMOTE) {
      ingestFiles(transfer.files, target);
      return;
    }
    const files = Array.from(transfer.files);
    const paths = droppedLocalPaths(transfer);
    const fileCounts = countDropNames(files.map(file => file.name));
    const pathCounts = countDropNames(paths.map(droppedBasename));
    const largeNames = files.filter(file => file.size > MAX_ATTACHMENT_BYTES).map(file => file.name);
    const large = new Set(largeNames);
    const missingNames = largeNames.filter(name => (pathCounts.get(name) ?? 0) < fileCounts.get(name)!);
    ingestFiles(files.filter(file => file.size <= MAX_ATTACHMENT_BYTES), target);
    // A partial FileList can omit selected Explorer resources, even namesakes.
    const textPaths = paths.filter(path => {
      const name = droppedBasename(path);
      const fileCount = fileCounts.get(name) ?? 0;
      const pathCount = pathCounts.get(name)!;
      return pathCount > fileCount || (pathCount === fileCount && large.has(name));
    });
    if (textPaths.length) {
      const edit = messageEditRef.current;
      if (target.editing && edit) {
        updateMessageEdit({ ...edit, text: appendFilePaths(edit.text, textPaths), error: undefined });
      } else {
        setDraft(current => appendFilePaths(current, textPaths));
        setSendError("");
        setAttachmentError(null);
      }
    }
    if (missingNames.length) pickDesktopFiles(target, missingNames);
  };

  const cancelTextAttachment = () => {
    const uploadId = textAttachmentRef.current?.uploadId;
    if (uploadId) finishAttachmentUpload(uploadId);
    updateTextAttachment(null);
  };

  const saveTextAttachment = () => {
    const dialog = textAttachmentRef.current;
    if (!dialog || dialog.uploadId || !dialog.text.trim() || !attachmentTargetCurrent(dialog.target)) return;
    const rawName = dialog.name.trim() || `text-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
    const name = /\.txt$/i.test(rawName) ? rawName : `${rawName}.txt`;
    if (name.length > 255 || /[\\/\x00-\x1f]/.test(name)) {
      updateTextAttachment({ ...dialog, error: "Введите имя файла без папок и управляющих символов (до 255 знаков)." });
      return;
    }
    const file = new File([dialog.text], name, { type: "text/plain;charset=utf-8" });
    ingestFiles([file], dialog.target, { textDialogId: dialog.id });
  };

  useEffect(() => {
    const dialog = textAttachmentDialogRef.current;
    if (!textAttachment || !dialog) return;
    dialog.showModal();
    return () => {
      dialog.close();
      textAttachmentButtonRef.current?.focus();
    };
  }, [!!textAttachment]);

  useEffect(() => {
    const dialog = textAttachmentRef.current;
    if (dialog && (settingsOpen || archiveOpen || !attachmentTargetCurrent(dialog.target))) cancelTextAttachment();
  }, [feedPositionKey, settingsOpen, archiveOpen, messageEdit?.draftId, messageEdit?.phase, agentReady, agentSwitching]);

  const onProjectChange = (value: string) => {
    if (value === "__add__") {
      post({ type: "addProject" });
      return;
    }
    if (value === "__manage__") {
      post({ type: "manageProjects" });
      return;
    }
    if (value === activeRef.current) return;
    cancelMessageEdit(false);
    clearServerTest();
    updateTaskSnapshot(null);
    pendingAgentRef.current = null;
    pendingSessionRef.current = null;
    setAgentSwitching(false);
    if (chatId) {
      pendingProjectRef.current = value;
      setProjectSwitching(true);
    } else {
      replaceBinding(value, undefined);
      setAgentReady(false);
    }
    activeRef.current = value;
    setActivePath(value);
    post(chatId
      ? { type: "selectChatProject", chatId, projectPath: value }
      : { type: "selectProject", path: value });
  };

  const onProviderChange = (value: string) => {
    if (busy || !agentReady || pendingAgentRef.current || pendingProjectRef.current || pendingSessionRef.current) return;
    const profile = apiProviders.find(entry => `api:${entry.id}` === value);
    if (!profile && value !== "claude" && value !== "codex") return;
    const nextAgent = value === "claude" ? "claude" : "codex";
    const recordId = bindingRef.current.recordId;
    const switchingApi = !!(profile || apiBinding.apiProfileId);
    if (switchingApi && !recordId) return;
    cancelMessageEdit(false);
    setChoice(null);
    setAgentSwitching(true);
    if (switchingApi && recordId) {
      const profileId = profile?.id ?? null;
      pendingAgentRef.current = { agent: nextAgent, profileId };
      post({ type: "selectApiProvider", profileId, agent: nextAgent, path: activePath, recordId });
    } else {
      pendingAgentRef.current = { agent: nextAgent };
      post(chatId ? { type: "selectChatAgent", chatId, agent: nextAgent }
        : { type: "selectAgent", agent: nextAgent, path: activePath });
    }
  };

  const openApiSettings = (action: ApiModelSettingsTarget["action"], trigger: HTMLButtonElement) => {
    const { projectPath, recordId } = bindingRef.current;
    const apiProfileId = apiBinding.apiProfileId;
    if (apiPicker || apiSettingsDisabled || !recordId || projectPath !== activePath || !apiProfileId) return;
    const target = { action, path: projectPath, recordId, apiProfileId };
    const requestId = draftId();
    apiPickerTrigger.current = trigger;
    setApiPicker({ target, requestId, value: "" });
    post({ type: "apiModelSettings", ...target, requestId });
  };

  const apiPickerIsCurrent = !!apiPicker && agentReady && !agentSwitching && !projectSwitching &&
    (!busy || !!apiPicker.saveRequestId || !!apiPicker.saveError) && !settingsOpen && !archiveOpen &&
    apiPicker.target.path === activePath && apiPicker.target.recordId === bindingRef.current.recordId &&
    apiPicker.target.apiProfileId === apiBinding.apiProfileId;
  useEffect(() => {
    if (apiPicker && !apiPickerIsCurrent) setApiPicker(null);
  }, [apiPicker, apiPickerIsCurrent]);
  useEffect(() => {
    const dialog = apiDialogRef.current;
    if (!dialog || !apiPickerIsCurrent) return;
    dialog.showModal();
    return () => {
      dialog.close();
      apiPickerTrigger.current?.focus();
    };
  }, [apiPickerIsCurrent]);

  const saveRequestId = apiPicker?.saveRequestId;
  useEffect(() => {
    if (!saveRequestId) return;
    const timer = setTimeout(() => setApiPicker(picker => picker?.saveRequestId === saveRequestId
      ? { ...picker, saveRequestId: undefined, saveError: "Подтверждение сохранения не получено. Повторите попытку или закройте окно." }
      : picker), 20_000);
    return () => clearTimeout(timer);
  }, [saveRequestId]);

  const applyApiSetting = () => {
    if (!apiPickerIsCurrent || !apiPicker?.values || apiPicker.error || saveRequestId || busy || invalidManualModel) return;
    const value = apiPicker.value.trim();
    if (value && !apiPicker.manual && !apiPicker.values.includes(value)) return;
    const requestId = draftId();
    setApiPicker({ ...apiPicker, saveRequestId: requestId, saveError: undefined });
    post({ type: "applyApiModelSetting", ...apiPicker.target, requestId, value });
  };

  const formatElapsed = (s: number) =>
    s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${s % 60} с`;

  /** Дата и время сообщения по часам компьютера: 25.08.2026, 14:37. */
  const formatStamp = (ts: number) =>
    new Date(ts).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

  /** Иммутабельное обновление формы настроек. */
  const up = (fn: (f: SettingsSnapshot) => void) =>
    setForm((f) => {
      if (!f) return f;
      const copy = structuredClone(f);
      fn(copy);
      return copy;
    });

  const upServer = (fn: (f: SettingsSnapshot) => void) => {
    clearServerTest();
    up(fn);
  };
  const changePassword = (value: string | undefined) => {
    clearServerTest();
    setNewPassword(value);
  };
  const closeSettings = () => {
    clearServerTest();
    setSettingsOpen(false);
  };

  const num = (v: string, fallback: number) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  const dropProject = (target: string, event: ReactDragEvent<HTMLDivElement>) => {
    const source = draggedProjectRef.current;
    if (!source || source === target || !projects.some((project) => projectKey(project) === source)) return;
    event.preventDefault();
    const bounds = event.currentTarget.getBoundingClientRect();
    const after = event.clientY > bounds.top + bounds.height / 2;
    const order = projects.map(projectKey).filter((path) => path !== source);
    const targetIndex = order.indexOf(target);
    if (targetIndex < 0) return;
    order.splice(targetIndex + (after ? 1 : 0), 0, source);
    post({ type: "reorderProjects", paths: order });
    draggedProjectRef.current = null;
    setDraggedProject(null);
  };

  // Keep the same keyed editor mounted on settings/archive screens, including pending save acknowledgements.
  const taskCard = taskSnapshot && activePath ? (
    <TaskCheckpoint
      key={JSON.stringify(taskSnapshot.identity)}
      snapshot={taskSnapshot}
      hidden={settingsOpen || archiveOpen}
      disabled={!agentReady || agentSwitching}
      onSave={post}
      onInsert={fields => {
        updateComposerDraft(appendTaskCheckpoint(composerDraft, fields));
        setSlashDismissed(true);
        composerRef.current?.focus();
      }}
    />
  ) : null;

  if (archiveOpen) {
    return (
      <div className="app">
        {taskCard}
        <header className="topbar">
          <button className="finish-btn" onClick={() => setArchiveOpen(false)}>← Назад</button>
          <span className="session">Архив Agent Hub</span>
        </header>
        <main className="feed settings">
          <ProjectArchiveList projects={archivedProjects} onRestore={(path) => post({ type: "restoreProject", path })} />
        </main>
      </div>
    );
  }

  if (settingsOpen) {
    return (
      <div className="app">
        {taskCard}
        <header className="topbar">
          <button className="finish-btn" onClick={closeSettings}>
            ← Назад
          </button>
          <span className="session">Настройки Agent Hub</span>
        </header>
        <main className="feed settings">
          {!form ? (
            <div className="empty">Загрузка…</div>
          ) : (
            <>
              <section>
                <h3>🗂 Все проекты</h3>
                {projects.length === 0 && <div className="empty">Проектов пока нет.</div>}
                {projects.map((p, index) => (
                  <div
                    key={projectKey(p)}
                    data-project-key={projectKey(p)}
                    className={`proj-row${draggedProject === projectKey(p) ? " dragging" : ""}`}
                    onDragOver={(event) => {
                      if (draggedProjectRef.current) {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                      }
                    }}
                    onDrop={(event) => dropProject(projectKey(p), event)}
                  >
                    <div className="proj-order" hidden={REMOTE}>
                      <button
                        className="finish-btn project-drag-handle"
                        draggable
                        title="Перетащите проект для изменения порядка. Клавиши ↑ и ↓ также меняют порядок"
                        aria-label={`Изменить порядок проекта ${p.name}`}
                        onDragStart={(event) => {
                          draggedProjectRef.current = projectKey(p);
                          setDraggedProject(projectKey(p));
                          event.dataTransfer.setData("application/x-agent-hub-project", projectKey(p));
                          event.dataTransfer.effectAllowed = "move";
                        }}
                        onDragEnd={() => { draggedProjectRef.current = null; setDraggedProject(null); }}
                        onKeyDown={(event) => {
                          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                          event.preventDefault();
                          post({ type: "moveProject", path: projectKey(p), direction: event.key === "ArrowUp" ? "up" : "down" });
                        }}
                      >↕</button>
                      <button className="finish-btn" disabled={index === 0} title="Поднять проект" aria-label={`Поднять проект ${p.name}`}
                        onClick={() => post({ type: "moveProject", path: projectKey(p), direction: "up" })}>↑</button>
                      <button className="finish-btn" disabled={index === projects.length - 1} title="Опустить проект" aria-label={`Опустить проект ${p.name}`}
                        onClick={() => post({ type: "moveProject", path: projectKey(p), direction: "down" })}>↓</button>
                    </div>
                    <span className="proj-name" title={p.path}>
                      {projectKey(p) === activePath ? "● " : "📁 "}
                      {p.name}
                    </span>
                    <span className="proj-path" title={p.path}>{p.path}</span>
                    {p.serverHost && <span className="proj-server">сервер: {p.serverHost}</span>}
                    <div className="proj-actions" hidden={REMOTE}>
                      <button
                        className="finish-btn project-copy-btn"
                        title="Архивировать проект вместе с папкой"
                        aria-label={`Архивировать проект ${p.name}`}
                        onClick={() => post({ type: "archiveProject", path: projectKey(p) })}
                      >📦</button>
                      <button
                        className="finish-btn project-copy-btn"
                        title="Создать копию настроек проекта, используя ту же папку"
                        aria-label={`Копировать настройки проекта ${p.name} в ту же папку`}
                        onClick={() => post({ type: "duplicateProject", path: projectKey(p), copyFolder: false })}
                      >
                        ⧉
                      </button>
                      <button
                        className="finish-btn project-copy-btn"
                        title="Скопировать папку проекта рядом и создать для неё копию проекта"
                        aria-label={`Дублировать папку проекта ${p.name}`}
                        onClick={() => post({ type: "duplicateProject", path: projectKey(p), copyFolder: true })}
                      >
                        📁+
                      </button>
                    </div>
                    <button
                      className="finish-btn delete-btn"
                      hidden={REMOTE}
                      title="Удалить проект: убрать из списка или удалить вместе с папкой (в Корзину)"
                      onClick={() => post({ type: "deleteProject", path: projectKey(p) })}
                    >
                      🗑
                    </button>
                  </div>
                ))}
                <div className="set-actions" style={{ paddingTop: 6, paddingBottom: 0 }}>
                  <button
                    className="finish-btn"
                    hidden={REMOTE}
                    onClick={() => post({ type: "addProject" })}
                  >
                    ＋ Добавить проект…
                  </button>
                </div>
              </section>

              <ProjectArchiveList projects={archivedProjects} onRestore={(path) => post({ type: "restoreProject", path })} />

              {form.project && (
                <section>
                  <h3>📁 Проект «{form.project.name}»</h3>
                  <div className="set-hint">Папка: {form.project.path}</div>
                  {projects.some((p) => projectKey(p) !== projectKey(form.project!) && p.path === form.project!.path) && (
                    <div className="set-hint">
                      Эту папку используют несколько проектов. Настройки и чаты раздельные,
                      файлы и ветка git общие.
                    </div>
                  )}
                  <label className="set-row">
                    <span>Название</span>
                    <input
                      value={form.project.name}
                      onChange={(e) => up((f) => (f.project!.name = e.target.value))}
                    />
                  </label>
                  <label className="set-row">
                    <span>GitHub</span>
                    <input
                      value={form.project.githubRepo ?? ""}
                      placeholder="https://github.com/user/repo"
                      onChange={(e) => up((f) => (f.project!.githubRepo = e.target.value || undefined))}
                    />
                  </label>
                  <label className="set-row">
                    <span>Ветка git</span>
                    <input
                      value={form.project.branch ?? ""}
                      placeholder="main"
                      onChange={(e) => up((f) => (f.project!.branch = e.target.value || undefined))}
                    />
                  </label>
                  <label className="set-row">
                    <span>Сервер (хост)</span>
                    <input
                      value={form.project.serverHost ?? ""}
                      placeholder="1.2.3.4 или SSH-алиас"
                      onChange={(e) => upServer((f) => (f.project!.serverHost = e.target.value || undefined))}
                    />
                  </label>
                  <label className="set-row">
                    <span>Протокол</span>
                    <select
                      value={form.project.serverProtocol ?? "ssh"}
                      onChange={(e) =>
                        upServer((f) => {
                          const v = e.target.value as "ssh" | "sftp" | "ftp";
                          f.project!.serverProtocol = v === "ssh" ? undefined : v;
                        })
                      }
                    >
                      <option value="ssh">SSH — полный доступ к шеллу</option>
                      <option value="sftp">SFTP — файлы поверх SSH</option>
                      <option value="ftp">FTP — классический хостинг</option>
                    </select>
                  </label>
                  <label className="set-row">
                    <span>Порт</span>
                    <input
                      type="number"
                      value={form.project.serverPort ?? ""}
                      placeholder={form.project.serverProtocol === "ftp" ? "21" : "22"}
                      onChange={(e) =>
                        upServer((f) => {
                          const n = parseInt(e.target.value, 10);
                          f.project!.serverPort =
                            Number.isFinite(n) && n >= 1 && n <= 65535 ? n : undefined;
                        })
                      }
                    />
                  </label>
                  <label className="set-row">
                    <span>Логин</span>
                    <input
                      value={form.project.serverUser ?? ""}
                      placeholder="deploy"
                      onChange={(e) => upServer((f) => (f.project!.serverUser = e.target.value || undefined))}
                    />
                  </label>
                  <label className="set-row">
                    <span>Пароль сервера</span>
                    <input
                      type="password"
                      value={newPassword ?? ""}
                      placeholder={
                        newPassword === ""
                          ? "будет удалён"
                          : form.projectHasPassword
                            ? "задан · пусто — не менять"
                            : "не задан"
                      }
                      onChange={(e) => changePassword(e.target.value || undefined)}
                    />
                  </label>
                  {form.projectHasPassword && newPassword !== "" && (
                    <button className="finish-btn set-inline" onClick={() => changePassword("")}>
                      Удалить сохранённый пароль
                    </button>
                  )}
                  <label className="set-row" hidden={REMOTE}>
                    <span>Доступы (env)</span>
                    <button
                      className="finish-btn"
                      onClick={() => post({ type: "manageSecretEnv" })}
                    >
                      🔐 {form.secretEnvNames.length > 0
                        ? form.secretEnvNames.join(", ")
                        : "Добавить доступы…"}
                    </button>
                  </label>
                  <div className="set-hint">
                    Логины, ключи API, пароли БД и т.п. Значения хранятся в защищённом
                    хранилище и передаются агенту только переменными окружения — в чат
                    и промпт попадают лишь имена переменных.
                  </div>
                  {!REMOTE && <ProjectAccesses
                    key={JSON.stringify([chatId, activePath, projectKey(form.project)])}
                    projectPath={projectKey(form.project)}
                    chatId={chatId}
                    visible={!boardArchiveOpen}
                    snapshot={projectAccessSnapshot}
                    testResult={projectAccessTestResult}
                    onPost={post}
                  />}
                  <label className="set-row">
                    <span>Заметки</span>
                    <input
                      value={form.project.server ?? ""}
                      placeholder="прод, логи, деплой…"
                      onChange={(e) => up((f) => (f.project!.server = e.target.value || undefined))}
                    />
                  </label>
                  <div className="set-actions" style={{ paddingBottom: 0 }}>
                    <button
                      className="finish-btn"
                      disabled={!form.project.serverHost || visibleServerTest.status === "pending"}
                      title="Проверить текущие поля формы без сохранения настроек"
                      onClick={() => {
                        if (!serverDraft) return;
                        const requestId = globalThis.crypto?.randomUUID?.() ??
                          `${Date.now()}-${Math.random().toString(36).slice(2)}`;
                        updateServerTest(beginServerTest(serverDraft, requestId));
                        post({ type: "testServer", ...serverDraft, requestId });
                      }}
                    >
                      {visibleServerTest.status === "pending" ? "⏳ Проверяю…" : "🔌 Проверить поля формы"}
                    </button>
                  </div>
                  <div className="set-hint">
                    Проверяются текущие поля формы. Чтобы агент использовал эти настройки,
                    нажмите «Сохранить».
                  </div>
                  {visibleServerTest.status === "ok" && <div className="test-ok">✓ {visibleServerTest.message}</div>}
                  {visibleServerTest.status === "fail" && (
                    <div className="danger-hint" style={{ paddingLeft: 0 }}>
                      ✗ {visibleServerTest.message}
                    </div>
                  )}
                  <div className="set-actions" style={{ paddingBottom: 0 }}>
                    <button
                      className="finish-btn delete-btn"
                      hidden={REMOTE}
                      title="Убрать проект из списка или удалить вместе с папкой (папка уедет в Корзину)"
                      onClick={() =>
                        post({ type: "deleteProject", path: projectKey(form.project!) })
                      }
                    >
                      🗑 Удалить проект…
                    </button>
                  </div>
                </section>
              )}

              <AgentDefaultsSettings
                value={form.agentDefaults}
                profiles={{ claude: form.claude, codex: form.codex }}
                catalog={form.agentCatalog}
                activeAgent={agent}
                onChange={(defaults) => up((next) => { next.agentDefaults = defaults; })}
                onProfileChange={(provider, profile) => up((next) => {
                  next[provider].model = profile.model;
                  next[provider].effort = profile.effort;
                })}
              />

              {!REMOTE && <section>
                <h3>API-провайдеры</h3>
                <button className="finish-btn" type="button" onClick={() => post({ type: "manageApiProviders" })}>
                  Настроить API-провайдеры…
                </button>
              </section>}

              <section>
                <h3>Claude</h3>
                <label className="set-row">
                  <span>Разрешения</span>
                  <select
                    value={form.claude.permissionMode}
                    onChange={(e) => up((f) => (f.claude.permissionMode = e.target.value))}
                  >
                    <option value="default">с подтверждениями</option>
                    <option value="acceptEdits">правки без спроса</option>
                    <option value="bypassPermissions">⚠️ YOLO — без подтверждений</option>
                  </select>
                </label>
                {form.claude.permissionMode === "bypassPermissions" && (
                  <div className="danger-hint">
                    dangerously-skip-permissions: агент выполняет любые операции без вопросов.
                  </div>
                )}
                <label className="set-row">
                  <span>Лимит шагов</span>
                  <input
                    type="number"
                    value={form.claude.maxTurns}
                    title="0 — без лимита"
                    onChange={(e) => up((f) => (f.claude.maxTurns = num(e.target.value, 0)))}
                  />
                </label>
                <label className="set-row">
                  <span>Окно контекста</span>
                  <input
                    type="number"
                    value={form.claude.contextWindow}
                    title="0 — автоматически по модели"
                    onChange={(e) =>
                      up((f) => (f.claude.contextWindow = num(e.target.value, 0)))
                    }
                  />
                </label>
              </section>

              <section>
                <h3>GPT (Codex)</h3>
                <label className="set-row">
                  <span>Песочница</span>
                  <select
                    value={form.codex.sandbox}
                    disabled={form.codex.yolo}
                    onChange={(e) => up((f) => (f.codex.sandbox = e.target.value))}
                  >
                    <option value="read-only">read-only — только чтение</option>
                    <option value="workspace-write">workspace-write — запись в проект</option>
                    <option value="danger-full-access">danger-full-access</option>
                  </select>
                </label>
                <label className="set-row set-check">
                  <input
                    type="checkbox"
                    checked={form.codex.yolo}
                    onChange={(e) => up((f) => (f.codex.yolo = e.target.checked))}
                  />
                  <span>⚠️ YOLO — без песочницы и подтверждений</span>
                </label>
                {form.codex.yolo && (
                  <div className="danger-hint">
                    --dangerously-bypass-approvals-and-sandbox: полный доступ к системе.
                  </div>
                )}
                <label className="set-row">
                  <span>Окно контекста</span>
                  <input
                    type="number"
                    value={form.codex.contextWindow}
                    title="0 — автоматически"
                    onChange={(e) =>
                      up((f) => (f.codex.contextWindow = num(e.target.value, 0)))
                    }
                  />
                </label>
              </section>

              <section>
                <h3>Разрешения без клика (Claude)</h3>
                <label className="set-col">
                  <span>Инструменты (по одному в строке)</span>
                  <textarea
                    rows={3}
                    value={form.autoAllowTools.join("\n")}
                    placeholder={"WebSearch\nWebFetch"}
                    onChange={(e) =>
                      up(
                        (f) =>
                          (f.autoAllowTools = e.target.value
                            .split("\n")
                            .map((s) => s.trim())
                            .filter(Boolean)),
                      )
                    }
                  />
                </label>
                <label className="set-col">
                  <span>Префиксы bash-команд (по одному в строке)</span>
                  <textarea
                    rows={4}
                    value={form.autoAllowBash.join("\n")}
                    onChange={(e) =>
                      up(
                        (f) =>
                          (f.autoAllowBash = e.target.value
                            .split("\n")
                            .map((s) => s.trim())
                            .filter(Boolean)),
                      )
                    }
                  />
                </label>
              </section>

              <section>
                <h3>Интерфейс</h3>
                <label className="set-row">
                  <span>Автопрокрутка чата</span>
                  <select
                    value={form.autoScrollMode}
                    onChange={(e) => up((f) => (f.autoScrollMode = e.target.value))}
                  >
                    <option value="perProject">По проектам — галочка «⇣ авто» в статус-баре</option>
                    <option value="allOn">Включена во всех проектах</option>
                    <option value="allOff">Выключена во всех проектах</option>
                  </select>
                </label>
                <div className="set-hint">
                  «По проектам» — у каждого проекта своя галочка, значение запоминается.
                  Остальные режимы принудительно включают или выключают автопрокрутку
                  во всех проектах (галочка блокируется).
                </div>
              </section>

              <section>
                <h3>Git</h3>
                <label className="set-row set-check">
                  <input
                    type="checkbox"
                    checked={form.autoPull}
                    onChange={(e) => up((f) => (f.autoPull = e.target.checked))}
                  />
                  <span>Перед каждым ходом подтягивать новые коммиты из origin</span>
                </label>
                <div className="set-hint">
                  git fetch + fast-forward (при расхождении — rebase с автостэшем):
                  агент всегда работает с актуальной версией. Конфликты не решаются
                  автоматически — будет предупреждение.
                </div>
                <label className="set-row set-check">
                  <input
                    type="checkbox"
                    checked={form.autoCommit}
                    onChange={(e) => up((f) => (f.autoCommit = e.target.checked))}
                  />
                  <span>Автокоммит после каждого хода агента (Claude и Codex)</span>
                </label>
                <div className="set-hint">
                  Все изменения в папке проекта коммитятся с заголовком из промпта.
                  В коммит попадут и ваши ручные правки, сделанные во время хода.
                </div>
                <label className="set-row set-check">
                  <input
                    type="checkbox"
                    checked={form.autoPush}
                    disabled={!form.autoCommit}
                    onChange={(e) => up((f) => (f.autoPush = e.target.checked))}
                  />
                  <span>…и сразу пушить текущую ветку в origin</span>
                </label>
              </section>

              <section>
                <h3>Журнал сессий</h3>
                <label className="set-row">
                  <span>Папка</span>
                  <input
                    value={form.journalDir}
                    onChange={(e) => up((f) => (f.journalDir = e.target.value))}
                  />
                </label>
                <label className="set-row">
                  <span>Записей в контекст</span>
                  <input
                    type="number"
                    value={form.journalContextEntries}
                    onChange={(e) =>
                      up((f) => (f.journalContextEntries = num(e.target.value, 3)))
                    }
                  />
                </label>
              </section>

              <section hidden={REMOTE}>
                <h3>JSON-конфиг (продвинутое)</h3>
                <div className="set-hint">
                  Весь текущий конфиг: настройки агентов, allowlist, журнал и все
                  проекты. Правьте и нажмите «Применить» — проекты заменяются
                  списком из JSON целиком. Пароли сюда не входят.
                </div>
                <textarea
                  className="config-json"
                  rows={16}
                  spellCheck={false}
                  value={configJson}
                  onChange={(e) => {
                    setConfigJson(e.target.value);
                    setConfigResult(null);
                  }}
                />
                <div className="set-actions" style={{ paddingBottom: 0 }}>
                  <button
                    className="send set-save"
                    onClick={() => post({ type: "applyConfigJson", json: configJson })}
                  >
                    Применить JSON
                  </button>
                  <button
                    className="finish-btn"
                    title="Вернуть текущее сохранённое состояние"
                    onClick={() => {
                      setConfigResult(null);
                      post({ type: "getSettings" });
                    }}
                  >
                    Сбросить
                  </button>
                </div>
                {configResult && (
                  <div
                    className={configResult.ok ? "test-ok" : "danger-hint"}
                    style={{ paddingLeft: 0 }}
                  >
                    {configResult.ok ? "✓ " : "✗ "}
                    {configResult.message}
                  </div>
                )}
              </section>

              <section hidden={REMOTE}>
                <h3>Перенос настроек</h3>
                <div className="set-actions" style={{ paddingBottom: 0 }}>
                  <button
                    className="finish-btn"
                    title="Все настройки и проекты — в JSON-файл (пароли не выгружаются)"
                    onClick={() => post({ type: "exportSettings" })}
                  >
                    ⬇ Экспорт в JSON
                  </button>
                  <button
                    className="finish-btn"
                    title="Загрузить настройки из JSON: настройки перезапишутся, проекты добавятся/обновятся"
                    onClick={() => post({ type: "importSettings" })}
                  >
                    ⬆ Импорт из JSON
                  </button>
                </div>
              </section>

              <div className="set-actions">
                <button
                  className="send set-save"
                  onClick={() => {
                    post({ type: "saveSettings", settings: { ...form, newPassword } });
                    setAutoScrollMode(form.autoScrollMode);
                    closeSettings();
                  }}
                >
                  Сохранить
                </button>
                <button className="finish-btn" onClick={closeSettings}>
                  Отмена
                </button>
              </div>
            </>
          )}
        </main>
      </div>
    );
  }

  return (
    <div className="app" inert={projectSwitching} aria-busy={projectSwitching}>
      <header className="topbar">
        <div className="project-selector-row">
          <select
            className="project-select"
            aria-label="Проект"
            value={activePath}
            disabled={busy || projectSwitching || agentSwitching}
            onChange={(e) => onProjectChange(e.target.value)}
            title={
              activeProject
                ? [
                    activeProject.path,
                    activeProject.githubRepo,
                    activeProject.branch && `ветка: ${activeProject.branch}`,
                    activeProject.serverHost &&
                      `сервер: ${(activeProject.serverProtocol ?? "ssh").toUpperCase()} ${activeProject.serverUser ? activeProject.serverUser + "@" : ""}${activeProject.serverHost}${activeProject.serverPort ? ":" + activeProject.serverPort : ""}`,
                  ]
                    .filter(Boolean)
                    .join("\n")
                : ""
            }
          >
            {projects.length === 0 && <option value="">нет проектов</option>}
            {projects.map((p) => (
              <option key={projectKey(p)} value={projectKey(p)}>
                {attentionBy[projectKey(p)] ? "⚠️ " : busyBy[projectKey(p)] ? "⏳ " : "📁 "}
                {p.name}
              </option>
            ))}
            <option value="__add__" hidden={REMOTE}>＋ Добавить проект…</option>
            <option value="__manage__" hidden={REMOTE}>🗂 Все проекты: переключить / удалить…</option>
          </select>
          <ServerAddress host={activeProject?.serverHost} />
        </div>
        <select
          className="agent-select"
          aria-label="Провайдер чата"
          value={agentReady ? selectedProvider : ""}
          onChange={(e) => onProviderChange(e.target.value)}
          disabled={busy || agentSwitching || projectSwitching || !agentReady}
        >
          {!agentReady && <option value="" disabled>Загрузка провайдера…</option>}
          <option value="claude">Claude</option>
          <option value="codex">GPT (Codex)</option>
          {apiBinding.apiProfileId && !apiProvider &&
            <option value={`api:${apiBinding.apiProfileId}`} disabled>{apiBinding.apiProfileName ?? "API-провайдер"}</option>}
          {apiProviders.map(profile => (
            <option key={profile.id} value={`api:${profile.id}`} disabled={!bindingRef.current.recordId}>
              {profile.id === apiBinding.apiProfileId ? apiBinding.apiProfileName ?? profile.name : profile.name}
            </option>
          ))}
        </select>
        <button
          className="finish-btn"
          title="Новая сессия (текущая непустая сохранится в истории 🕘)"
          disabled={busy || agentSwitching || !agentReady}
          onClick={() => {
            cancelMessageEdit(false);
            const requestId = `session-${Date.now()}-${nextId++}`;
            pendingSessionRef.current = requestId;
            pendingAgentRef.current = null;
            setAgentSwitching(false);
            setAgentReady(false);
            post({ type: "newSession", requestId });
          }}
        >
          ＋ Новая
        </button>
        {!REMOTE && (
          <button
            className="finish-btn"
            title="Открыть независимый чат этого проекта в мультичате"
            disabled={!parallelSourceRecordId}
            onClick={() => {
              if (parallelSourceRecordId) post({ type: "createParallelChat", projectPath: activePath, recordId: parallelSourceRecordId });
            }}
          >
            ＋ Параллельный чат
          </button>
        )}
        <button
          className="finish-btn"
          title="История сессий проекта: вернуться к старой или удалить"
          disabled={busy || !agentReady || agentSwitching}
          onClick={() => post({ type: "showSessions" })}
        >
          🕘 История
        </button>
        <button
          className="finish-btn"
          hidden={REMOTE}
          title="Все проекты: переключиться, удалить любой (🗑 у строки), добавить"
          onClick={() => post({ type: "manageProjects" })}
        >
          🗂 Проекты
        </button>
        <button className="finish-btn" hidden={REMOTE} title="Архив проектов: восстановить проект вместе с папкой"
          onClick={() => setArchiveOpen(true)}>
          📦 Архив{archivedProjects.length > 0 ? ` (${archivedProjects.length})` : ""}
        </button>
        <button
          className="finish-btn"
          hidden={REMOTE || IN_MULTI_PANEL}
          title="Открыть несколько независимых чатов на одной панели"
          onClick={() => post({ type: "openMultiChat" })}
        >
          ▦ Мультичат
        </button>
        <button
          className="finish-btn"
          title="Записать итоги сессии в журнал (docs/journal) и начать новую"
          disabled={busy || !sessionId || !agentReady || agentSwitching || !bindingRef.current.recordId}
          onClick={() => {
            const { projectPath, recordId } = bindingRef.current;
            if (recordId) post({ type: "finishSession", agent, path: projectPath, recordId, apiProfileId: apiBinding.apiProfileId ?? null });
          }}
        >
          ✍ Итоги
        </button>
        <button
          className="finish-btn"
          title="Настройки: проект, модели агентов, effort, YOLO, пароль сервера"
          onClick={() => {
            setSettingsOpen(true);
            post({ type: "getSettings" });
          }}
        >
          ⚙
        </button>
        <button
          className="finish-btn"
          hidden={REMOTE || IN_MULTI_PANEL}
          title={
            IN_PANEL
              ? "Свернуть: вернуть чат в боковую панель"
              : "Во всю ширину: открыть чат вкладкой редактора (сайдбар спрячется)"
          }
          onClick={() => post({ type: "openFullView" })}
        >
          {IN_PANEL ? "⇲" : "⛶"}
        </button>
        <span className="session" title={sessionId ?? ""}>
          {sessionId ? `сессия ${sessionId.slice(0, 8)}…` : "новая сессия"}
        </span>
      </header>
      <div className={apiBinding.apiProfileId ? "statusbar api-statusbar" : "statusbar"}>
        <button
          className={`model-badge ${!apiBinding.apiProfileId && models[agent].fallbackFrom ? "model-fallback" : ""}`}
          title={
            apiBinding.apiProfileId ? "Выбрать модель API для следующего хода этой сессии" : (models[agent].fallbackFrom
              ? `Сработал фоллбэк: фактически отвечает ${models[agent].model}, хотя сессия начиналась на ${models[agent].fallbackFrom}. `
              : "") +
            (chatId
              ? "Клик — выбрать модель этой плитки или общую модель. Новая сессия использует правила по умолчанию"
              : "Клик — выбрать модель этой сессии или общую модель провайдера (применится со следующего хода)")
          }
          disabled={apiBinding.apiProfileId ? apiSettingsDisabled : !agentReady || agentSwitching}
          aria-haspopup={apiBinding.apiProfileId ? "dialog" : undefined}
          onClick={event => apiBinding.apiProfileId ? openApiSettings("model", event.currentTarget) : post({ type: "pickModel", agent })}
        >
          {apiBinding.apiProfileId ? apiBinding.apiProfileModel ?? apiProvider?.model ?? "Модель профиля API" : models[agent].fallbackFrom
            ? `⚠️ ${models[agent].model} (фоллбэк с ${models[agent].fallbackFrom})`
            : models[agent].model || "модель: по умолчанию CLI"}
        </button>
        <button
          className="safety-btn"
          title={apiBinding.apiProfileId ? "Выбрать глубину размышлений API для следующего хода. Авто — по умолчанию в Codex или у провайдера." :
            "Effort этой сессии — глубина размышлений выбранного агента. Клик — выбрать (применится со следующего хода)"}
          disabled={apiBinding.apiProfileId ? apiSettingsDisabled : !agentReady || agentSwitching}
          aria-haspopup={apiBinding.apiProfileId ? "dialog" : undefined}
          onClick={event => apiBinding.apiProfileId ? openApiSettings("effort", event.currentTarget) : post({ type: "pickEffort", agent })}
        >
          ⚡ {apiBinding.apiProfileId ? apiBinding.apiProfileEffort || "Авто" : efforts[agent] || "effort: авто"}
        </button>
        <button
          className={`safety-btn ${safety[agent]?.dangerous ? "safety-danger" : ""}`}
          title="Режим разрешений выбранного агента — клик переключает (Claude: подтверждения → правки без спроса → YOLO; Codex: песочница ↔ YOLO)"
          disabled={!agentReady || agentSwitching}
          onClick={() => post({ type: "cycleSafety", agent })}
        >
          {safety[agent]?.label ?? "🔒"}
        </button>
        <label
          className="autoscroll-check"
          title={
            autoScrollForced
              ? `Задано общей настройкой (⚙ → Интерфейс): автопрокрутка ${autoScrollOn ? "включена" : "выключена"} во всех проектах`
              : "Автопрокрутка чата к новым сообщениям. Галочка своя у каждого проекта, значение запоминается"
          }
        >
          <input
            type="checkbox"
            checked={autoScrollOn}
            disabled={autoScrollForced}
            onChange={(e) =>
              setAutoScrollBy((prev) => ({ ...prev, [activePath]: e.target.checked }))
            }
          />
          ⇣ авто
        </label>
        {contextUsage[agent] && (
          <span
            className="ctx"
            title={`Контекст: ~${contextUsage[agent]!.used.toLocaleString("ru-RU")} из ${contextUsage[agent]!.max.toLocaleString("ru-RU")} токенов`}
          >
            <span className="ctx-bar">
              <span
                className={`ctx-fill ${
                  contextUsage[agent]!.used / contextUsage[agent]!.max > 0.85
                    ? "ctx-danger"
                    : contextUsage[agent]!.used / contextUsage[agent]!.max > 0.6
                      ? "ctx-warn"
                      : ""
                }`}
                style={{
                  width: `${Math.min(100, Math.round((contextUsage[agent]!.used / contextUsage[agent]!.max) * 100))}%`,
                }}
              />
            </span>
            контекст {Math.min(100, Math.round((contextUsage[agent]!.used / contextUsage[agent]!.max) * 100))}%
          </span>
        )}
        <button
          className="safety-btn"
          hidden={REMOTE}
          title="Показать контекст агента: что он получит из базы проекта со следующим сообщением (карточка проекта, журнал, лента другого агента) и точный промпт последнего хода"
          disabled={!agentReady || agentSwitching}
          onClick={() => post({ type: "showContext", agent })}
        >
          🧠
        </button>
      </div>

      {taskCard}

      <main className="feed" ref={attachFeed} onScroll={updateAtBottom}>
        {items.length === 0 && (
          <div className="empty">
            Спросите что-нибудь — агент работает в папке выбранного проекта: читает
            файлы, выполняет команды, коммитит. Проекты добавляются через «＋ Добавить
            проект…». Пока агент работает, можно переключиться на другой проект и
            продолжить там — ход не прервётся.
          </div>
        )}
        {rendered.map((it) => {
          if (it.role === "toolGroup") {
            // Одиночное действие — та же строка-кнопка, клик раскрывает детали.
            if (it.tools.length === 1) {
              const t = it.tools[0];
              const isOpen = !!openGroups[t.id];
              return (
                <div key={`g-${it.id}`} className="tool-group">
                  <button
                    className="tool-group-header"
                    title={isOpen ? "Свернуть" : "Показать детали"}
                    onClick={() => toggleGroup(t.id)}
                  >
                    <span className="tool-group-arrow">{isOpen ? "▾" : "▸"}</span>
                    🔧 {t.toolName}
                    {t.summary && <span className="tool-group-names"> · {t.summary}</span>}
                  </button>
                  {isOpen && t.summary && <pre className="tool-detail">{t.summary}</pre>}
                </div>
              );
            }

            const isOpen = !!openGroups[it.id];
            const names = [...new Set(it.tools.map((t) => t.toolName))];
            return (
              <div key={`g-${it.id}`} className="tool-group">
                <button
                  className="tool-group-header"
                  title={isOpen ? "Свернуть" : "Развернуть список действий"}
                  onClick={() => toggleGroup(it.id)}
                >
                  <span className="tool-group-arrow">{isOpen ? "▾" : "▸"}</span>
                  🔧 {it.tools.length} {pluralActions(it.tools.length)}
                  <span className="tool-group-names">
                    {" · "}
                    {names.slice(0, 3).join(", ")}
                    {names.length > 3 ? "…" : ""}
                  </span>
                </button>
                {isOpen && (
                  <div className="tool-group-list">
                    {it.tools.map((t) => (
                      <div key={t.id} className="tool-line">
                        <span className="tool-line-name">🔧 {t.toolName}</span>
                        {t.summary && <pre className="tool-detail">{t.summary}</pre>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          }
          switch (it.role) {
            case "user": {
              const editReason = it.sentMessage?.editUnavailableReason ||
                (!it.sentMessage ? "Для этого сообщения нет сохранённой точки редактирования." :
                  editBlocked ? "Дождитесь завершения работы или переключения чата." :
                    messageEdit ? "Завершите текущее редактирование." : undefined);
              return (
                <div key={it.id} className="msg user">
                  {it.text}
                  {it.attachments && it.attachments.length > 0 && (
                    <div className="msg-attachments">📎 {it.attachments.join(", ")}</div>
                  )}
                  <div className="msg-footer">
                    {it.ts && <span className="msg-time">{formatStamp(it.ts)}</span>}
                    <button
                      type="button"
                      className="msg-edit"
                      aria-label="Редактировать сообщение"
                      title={editReason || "Редактировать сообщение"}
                      disabled={!!editReason}
                      onClick={(event) => beginMessageEdit(it, event.currentTarget)}
                    >
                      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                        <path d="m10.8 2.4 2.8 2.8M2.5 13.5l3.4-.7 7.7-7.7a1.2 1.2 0 0 0 0-1.7l-1-1a1.2 1.2 0 0 0-1.7 0l-7.7 7.7-.7 3.4Z" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                  </div>
                  {messageEditError && messageEditError.messageId === it.sentMessage?.messageId &&
                    <div className="message-edit-inline-error" role="alert">{messageEditError.text}</div>}
                </div>
              );
            }
            case "assistant":
              return (
                <div key={it.id} className="msg assistant md">
                  <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
                    {it.text}
                  </ReactMarkdown>
                  {it.streaming && <span className="cursor">▌</span>}
                  {it.ts && !it.streaming && <div className="msg-time">{formatStamp(it.ts)}</div>}
                </div>
              );
            case "meta":
              return (
                <div key={it.id} className={`meta ${it.ok ? "" : "meta-error"}`}>
                  {it.ok ? "готово" : "завершено с ошибкой"}
                  {it.durationMs !== undefined && ` · ${(it.durationMs / 1000).toFixed(1)} с`}
                  {it.numTurns !== undefined && ` · шагов: ${it.numTurns}`}
                  {it.costUsd !== undefined && ` · $${it.costUsd.toFixed(4)}`}
                </div>
              );
            case "info":
              return (
                <div key={it.id} className="meta">
                  {it.text}
                </div>
              );
            case "error":
              return (
                <div key={it.id} className="msg error">
                  {it.text}
                </div>
              );
            case "permission": {
              if (it.kind === "question") {
                return (
                  <div key={it.id} className={`perm-card perm-${it.status}`}>
                    <div className="perm-title">❓ {it.question}</div>
                    {it.status === "pending" ? (
                      <div className="q-options">
                        {(it.options ?? []).map((o) => (
                          <button
                            key={o.label}
                            className="q-option"
                            onClick={() => answerPermission(it.requestId, false, o.label)}
                          >
                            {o.label}
                            {o.description && <span className="q-desc">{o.description}</span>}
                          </button>
                        ))}
                        <QuestionCustomAnswer
                          onSubmit={(t) => answerPermission(it.requestId, false, t)}
                        />
                      </div>
                    ) : (
                      <div className="perm-status">
                        {it.answerText ? `Ответ: ${it.answerText}` : "✗ без ответа"}
                      </div>
                    )}
                  </div>
                );
              }
              return (
                <div key={it.id} className={`perm-card perm-${it.status}`}>
                  <div className="perm-title">
                    ⚠️ Агент хочет выполнить: <b>{it.toolName}</b>
                  </div>
                  <pre className="perm-input">{it.inputPreview}</pre>
                  {it.status === "pending" ? (
                    <div className="perm-actions">
                      <button
                        className="perm-allow"
                        onClick={() => answerPermission(it.requestId, true)}
                      >
                        ✓ Разрешить
                      </button>
                      <button
                        className="perm-deny"
                        onClick={() => answerPermission(it.requestId, false)}
                      >
                        ✗ Отклонить
                      </button>
                    </div>
                  ) : (
                    <div className="perm-status">
                      {it.status === "allowed" ? "✓ разрешено" : "✗ отклонено"}
                    </div>
                  )}
                </div>
              );
            }
          }
        })}
        {busy && (
          <div className="activity">
            <span className="spinner" />
            {activity ?? "Работает…"}
            {elapsed > 0 && <span className="activity-time"> · {formatElapsed(elapsed)}</span>}
          </div>
        )}
        {!atBottom && (
          <div className="scroll-down-wrap">
            <button
              className="scroll-down"
              title="К последнему сообщению"
              onClick={scrollFeedToBottom}
            >
              ⇣
            </button>
          </div>
        )}
        <div ref={bottomRef} />
      </main>

      <footer
        className={`composer${composerExpanded ? " composer-expanded" : ""}`}
        onDragEnter={acceptFileDrag}
        onDragOver={acceptFileDrag}
        onDrop={dropComposerFiles}
        onKeyDown={(event) => {
          if (event.key === "Escape" && messageEditRef.current && messageEditRef.current.phase !== "saving") {
            event.preventDefault();
            event.stopPropagation();
            cancelMessageEdit();
          }
        }}
      >
        <div
          className="composer-resizer"
          title="Потяните, чтобы изменить высоту поля ввода. Двойной клик — снова автоматически"
          onPointerDown={startComposerResize}
          onDoubleClick={() => {
            setComposerHeight(null);
            setComposerExpanded(false);
          }}
        />
        {messageEdit && (
          <div className="message-edit-banner">
            <strong>Редактирование отправленного сообщения</strong>
            <span id={editHintId}>
              {messageEdit.phase === "preparing" ? "Загружаю исходное сообщение и вложения…" :
                messageEdit.phase === "saving" ? "Сохраняю новую ветку…" :
                  "Сохранение начнёт новую ветку. Оригинал останется в истории."}
            </span>
            {messageEdit.phase === "preparing" || messageEdit.phase === "saving"
              ? <span className="visually-hidden" role="status">{messageEdit.phase === "preparing" ? "Загрузка сообщения" : "Сохранение сообщения"}</span>
              : null}
          </div>
        )}
        {messageEdit?.error && <div className="message-edit-error" id={editErrorId} role="alert">{messageEdit.error}</div>}
        {messageEdit?.missingAttachments.length ? (
          <div className="attach-row" aria-label="Недоступные вложения">
            {messageEdit.missingAttachments.map((name, index) => (
              <span key={`${name}-${index}`} className="attach-chip missing-attachment" title="Прикрепите файл заново или уберите его перед сохранением">
                ⚠ {name} · недоступен
                <button type="button" className="attach-remove" aria-label={`Убрать недоступное вложение ${name}`}
                  title="Убрать недоступное вложение" disabled={editFormDisabled}
                  onClick={() => {
                    const edit = messageEditRef.current;
                    if (edit?.phase === "ready") updateMessageEdit({ ...edit,
                      missingAttachments: edit.missingAttachments.filter((_, position) => position !== index) });
                  }}>✕</button>
              </span>
            ))}
            <span className="message-edit-missing-hint">Прикрепите эти файлы заново или уберите их перед сохранением.</span>
          </div>
        ) : null}
        {(imageInputError || sendError) && <div className="message-edit-error" role="alert">{imageInputError || sendError}</div>}
        {!messageEdit && rejectedDrafts.filter(entry => entry.path === activePath && entry.recordId === bindingRef.current.recordId)
          .map(entry => (
            <div key={entry.requestId} className="message-edit-banner">
              <span role="alert">{entry.error}</span>
              <span>{entry.text.slice(0, 100) || entry.attachments.map(file => file.name).join(", ")}</span>
              <button type="button" className="finish-btn" disabled={!agentReady || agentSwitching || projectSwitching ||
                !!draft || !!pending.length || !!currentAttachmentUploads.length || !!textAttachment}
                title="Восстановить текст и вложения в пустое поле сообщения"
                onClick={() => {
                  if (bindingRef.current.recordId !== entry.recordId || bindingRef.current.projectPath !== entry.path ||
                      pendingAgentRef.current || pendingProjectRef.current || pendingSessionRef.current) return;
                  restoreIntoEmptyComposer.current = undefined;
                  normalAttachmentDraftRef.current = draftId();
                  setDraft(entry.text);
                  setPendingBy(prev => ({ ...prev, [entry.path]: entry.attachments }));
                  setRejectedDrafts(prev => prev.filter(item => item.requestId !== entry.requestId));
                }}>Восстановить черновик</button>
            </div>
          ))}
        {!messageEdit && attachmentError && <div className="message-edit-error" role="alert">{attachmentError}</div>}
        {!!currentAttachmentUploads.length && <div role="status">Добавляю вложения…</div>}
        {queue.length > 0 && !messageEdit && (
          <div className="attach-row">
            {queue.map((q, i) => (
              <span key={i} className="attach-chip queue-chip" title={q.text}>
                ⏳ {q.text.slice(0, 60)}
                {q.text.length > 60 ? "…" : ""}
                <button
                  className="attach-remove"
                  title="Скорректировать: докинуть это сообщение в идущий ход сейчас"
                  disabled={!agentReady || agentSwitching || projectSwitching}
                  onClick={() => {
                    if (pendingAgentRef.current || pendingProjectRef.current || pendingSessionRef.current) return;
                    setQueueBy((prev) => ({
                      ...prev,
                      [activePath]: (prev[activePath] ?? []).filter((_, j) => j !== i),
                    }));
                    postPrompt({ ...q, type: "steer", mode: "next" });
                  }}
                >
                  ↪
                </button>
                <button
                  className="attach-remove"
                  title="Убрать из очереди"
                  onClick={() =>
                    setQueueBy((prev) => ({
                      ...prev,
                      [activePath]: (prev[activePath] ?? []).filter((_, j) => j !== i),
                    }))
                  }
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}
        {pending.length > 0 && (
          <div className="attach-row">
            {pending.map((a) => (
              <span key={a.path} className="attach-chip" title={a.path}>
                📎 <button type="button" className="attach-name" aria-label={`Открыть ${a.name}`}
                  onClick={() => post({ type: "openFile", path: a.path, project: activePath })}>{a.name}</button>
                {isImageAttachment(a.path) && <>
                  <button type="button" className="attach-action" aria-label={`Просмотр ${a.name}`}
                    onClick={() => post({ type: "openFile", path: a.path, project: activePath })}>Просмотр</button>
                  <button type="button" className="attach-action" aria-label={`Заменить ${a.name}`}
                    disabled={busy || editFormDisabled || !agentReady || agentSwitching ||
                      currentAttachmentUploads.some(upload => upload.originalPath === a.path)}
                    onClick={() => {
                      const target = captureAttachmentTarget();
                      if (!target) return;
                      imageReplacementRef.current = { target, originalPath: a.path };
                      imageReplacementInputRef.current?.click();
                    }}>Заменить</button>
                </>}
                <button
                  className="attach-remove"
                  title="Убрать вложение"
                  aria-label={`Убрать вложение ${a.name}`}
                  disabled={editFormDisabled}
                  onClick={() => setPending((p) => p.filter((x) => x.path !== a.path))}
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}
        {slashList.length > 0 && (
          <div className="slash-menu">
            {slashList.map((c, i) => (
              <button
                key={c.name}
                className={`slash-item ${i === slashIdx ? "slash-active" : ""}`}
                onMouseEnter={() => setSlashIdx(i)}
                onClick={() => pickSlash(c)}
              >
                <span className="slash-name">/{c.name}</span>
                {c.argumentHint && <span className="slash-hint">{c.argumentHint}</span>}
                {c.description && <span className="slash-desc">{c.description}</span>}
              </button>
            ))}
          </div>
        )}
        {slashMatch && !messageEdit && !slashDismissed && slashList.length === 0 && agent === "codex" && (
          <div className="slash-menu slash-empty">
            У Codex команды — это файлы *.md в ~/.codex/prompts: имя файла станет командой.
          </div>
        )}
        <textarea
          ref={composerRef}
          value={composerDraft}
          aria-label={messageEdit ? "Редактируемое сообщение" : "Сообщение агенту"}
          aria-describedby={messageEdit ? `${editHintId}${messageEdit.error ? ` ${editErrorId}` : ""}` : undefined}
          aria-invalid={!!messageEdit?.error}
          readOnly={editFormDisabled}
          placeholder="Сообщение агенту… (Enter — отправить, «/» — команды CLI, Cmd+V — вставить скриншот, файлы можно перетащить)"
          onChange={(e) => {
            updateComposerDraft(e.target.value);
            setSlashDismissed(false);
            setSlashIdx(0);
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              ingestFiles(e.clipboardData.files);
            }
          }}
          onKeyDown={(e) => {
            if (slashList.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSlashIdx((i) => (i + 1) % slashList.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSlashIdx((i) => (i - 1 + slashList.length) % slashList.length);
                return;
              }
              if (e.key === "Tab" || e.key === "Enter") {
                e.preventDefault();
                pickSlash(slashList[Math.min(slashIdx, slashList.length - 1)]);
                return;
              }
              if (e.key === "Escape") {
                setSlashDismissed(true);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          rows={3}
        />
        <div className="actions">
          <div className="actions-left">
            <input ref={imageReplacementInputRef} type="file" hidden
              accept=".png,.jpg,.jpeg,.gif,.webp,.bmp" aria-label="Выбрать замену изображения"
              onChange={(e) => {
                const replacement = imageReplacementRef.current;
                imageReplacementRef.current = null;
                const file = e.target.files?.[0];
                if (replacement && file) ingestFiles([file], replacement.target, { originalPath: replacement.originalPath });
                e.target.value = "";
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const target = filePickerTargetRef.current;
                filePickerTargetRef.current = null;
                if (e.target.files?.length && target) ingestFiles(e.target.files, target);
                e.target.value = "";
              }}
            />
            <button
              className="attach-btn"
              aria-label="Прикрепить файлы"
              title={REMOTE ? "Прикрепить файлы" : "Прикрепить файлы. Файлы больше 20 МБ добавятся в сообщение как пути. Из проводника VS Code перетаскивайте с Shift."}
              disabled={(busy && (REMOTE || !!messageEdit)) || editFormDisabled || !agentReady || agentSwitching}
              onClick={() => {
                const target = captureAttachmentTarget();
                if (!target) return;
                if (REMOTE) {
                  filePickerTargetRef.current = target;
                  fileInputRef.current?.click();
                } else pickDesktopFiles(target);
              }}
            >
              📎
            </button>
            <button ref={textAttachmentButtonRef} type="button" className="attach-btn"
              aria-label="Прикрепить текст" title="Сохранить большой текст отдельным файлом .txt и прикрепить к сообщению"
              disabled={busy || editFormDisabled || !agentReady || agentSwitching}
              onClick={() => {
                const target = captureAttachmentTarget();
                if (target) updateTextAttachment({ id: draftId(), target, text: "", name: "" });
              }}>📄 Текст</button>
            <button
              className="attach-btn"
              hidden={REMOTE || !!messageEdit}
              title="Не отправлять агенту, а сохранить доступы из сообщения в переменные окружения выбранных проектов. Формат — по строке на переменную: SSH_PASSWORD=секрет"
              disabled={!draft.trim()}
              onClick={() =>
                post({ type: "sendSecretEnv", text: draft, path: activePath })
              }
            >
              🔐 в env
            </button>
            <button
              className="attach-btn expand-btn"
              title={
                composerExpanded
                  ? "Свернуть поле ввода"
                  : "Развернуть поле ввода — удобно вычитывать длинный текст"
              }
              onClick={() => {
                setComposerExpanded((v) => !v);
                setComposerHeight(null);
                composerRef.current?.focus();
              }}
            >
              {composerExpanded ? "⤡" : "⤢"}
            </button>
            {!messageEdit && <div className="mode-seg" role="radiogroup" aria-label="Режим отправки во время хода">
              {(
                [
                  ["now", "⚡ сразу", "Сразу: прервать текущий шаг агента и учесть сообщение немедленно"],
                  ["next", "↪ на шаге", "На ближайшем шаге: агент учтёт сообщение между шагами, не прерываясь"],
                  ["later", "⏳ после", "После хода: сообщение встанет в очередь и уйдёт, когда агент закончит"],
                ] as const
              ).map(([value, label, hint]) => (
                <button
                  key={value}
                  role="radio"
                  aria-checked={sendMode === value}
                  className={`mode-seg-btn${sendMode === value ? " active" : ""}`}
                  title={`Сообщение во время работы агента — ${hint}`}
                  onClick={() => setSendMode(value)}
                >
                  {label}
                </button>
              ))}
            </div>}
          </div>
          {messageEdit ? (
            <div className="message-edit-actions">
              <button type="button" className="cancel-edit" title="Отменить редактирование (Esc)"
                disabled={messageEdit.phase === "saving"} onClick={() => cancelMessageEdit()}>Отмена</button>
              {messageEdit.phase === "prepare-error" ? (
                <button type="button" className="send" disabled={editBlocked}
                  onClick={() => requestMessageEdit(messageEdit)}>Загрузить снова</button>
              ) : (
                <button type="button" className="send" onClick={send}
                  disabled={apiSendBlocked || editBlocked || editFormDisabled || !!messageEdit.missingAttachments.length ||
                    !!messageEdit.pendingUploads.length || (!composerDraft.trim() && !pending.length)}>
                  {messageEdit.phase === "saving" ? "Сохраняю…" : "Сохранить и отправить"}
                </button>
              )}
            </div>
          ) : busy ? (
            <>
              <button
                className="send"
                title={
                  sendMode === "now"
                    ? "Отправить немедленно: агент прервёт текущий шаг и учтёт сообщение"
                    : sendMode === "next"
                      ? "Докинуть в идущий ход: агент учтёт сообщение на ближайшем шаге"
                      : "Сообщение отправится автоматически после ответа агента"
                }
                onClick={send}
                disabled={apiSendBlocked || !agentReady || agentSwitching || !!currentAttachmentUploads.length || (!draft.trim() && pending.length === 0)}
              >
                {sendMode === "now" ? "⚡ Сразу" : sendMode === "next" ? "↪ Докинуть" : "⏳ В очередь"}
              </button>
              <button
                className="stop"
                onClick={() => {
                  setQueueBy((prev) => ({ ...prev, [activePath]: [] }));
                  setActivityBy((prev) => ({ ...prev, [activePath]: "Останавливаю…" }));
                  post({ type: "stop", path: activePath });
                }}
              >
                ⏹ Стоп
              </button>
            </>
          ) : (
            <button className="send" onClick={send} disabled={apiSendBlocked || !agentReady || agentSwitching || !!currentAttachmentUploads.length || (!draft.trim() && pending.length === 0)}>
              Отправить
            </button>
          )}
        </div>
      </footer>
      {apiPickerIsCurrent && (
        <dialog ref={apiDialogRef} className="text-attachment-dialog api-model-dialog" aria-labelledby={apiDialogId}
          onCancel={event => { event.preventDefault(); if (!saveRequestId) setApiPicker(null); }}>
          <h2 tabIndex={-1} autoFocus id={apiDialogId}>
            {apiPicker.target.action === "model" ? "Модель API" : "Глубина размышлений API"}
          </h2>
          {apiPicker.error && <p role="alert">{apiPicker.error}</p>}
          {apiPicker.saveError && <p role="alert">{apiPicker.saveError}</p>}
          {saveRequestId && <p role="status">Сохранение настройки…</p>}
          {!apiPicker.values && <p role="status">Загрузка вариантов…</p>}
          {apiPicker.values && !apiPicker.error && (
            <>
              {apiPicker.notice && <p role="status">{apiPicker.notice}</p>}
              {(apiPicker.target.action === "effort" || apiPicker.values.length > 0) && (
                <label>
                  {apiPicker.target.action === "model" ? "Модель для этого чата" : "Уровень для этого чата"}
                  <select aria-label={apiPicker.target.action === "model" ? "Модель для этого чата" : "Уровень для этого чата"}
                    disabled={!!saveRequestId || busy}
                    value={apiPicker.manual ? MANUAL_API_MODEL : apiPicker.value}
                    aria-describedby={apiPicker.target.action === "effort" ? `${apiDialogId}-hint` : undefined}
                    onChange={event => {
                      const manual = event.target.value === MANUAL_API_MODEL;
                      setApiPicker({ ...apiPicker, manual, value: manual ? "" : event.target.value, saveError: undefined });
                    }}>
                    <option value="">Из профиля API</option>
                    {!apiPicker.manual && apiPicker.value && !apiPicker.values.includes(apiPicker.value) &&
                      <option value={apiPicker.value} disabled>{apiPicker.value}</option>}
                    {apiPicker.values.map(value => <option key={value} value={value}>{value}</option>)}
                    {apiPicker.target.action === "model" && <option value={MANUAL_API_MODEL}>Ввести ID вручную…</option>}
                  </select>
                </label>
              )}
              {apiPicker.manual && (
                <>
                  <label>
                    ID модели API
                    <input aria-label="ID модели API" aria-describedby={`${apiDialogId}-hint`}
                      disabled={!!saveRequestId || busy}
                      aria-invalid={invalidManualModel} value={apiPicker.value} maxLength={256}
                      autoComplete="off" autoCapitalize="none" spellCheck={false}
                      onKeyDown={event => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        applyApiSetting();
                      }}
                      onChange={event => setApiPicker({ ...apiPicker, value: event.target.value, saveError: undefined })} />
                  </label>
                  <p id={`${apiDialogId}-hint`} role={invalidManualModel ? "alert" : undefined}>
                    {invalidManualModel ? "Введите ID модели без пробелов и управляющих символов." : "Пустое поле вернёт модель из профиля API."}
                  </p>
                </>
              )}
              {apiPicker.target.action === "effort" && <p id={`${apiDialogId}-hint`}>
                «Из профиля API» возвращает исходную настройку чата. Если в профиле выбрано «Авто», глубину задаёт Codex или сама модель.
              </p>}
            </>
          )}
          <div className="text-attachment-actions">
            <button type="button" disabled={!!saveRequestId} onClick={() => setApiPicker(null)}>{apiPicker.error ? "Закрыть" : "Отмена"}</button>
            {apiPicker.values && !apiPicker.error && <button type="button" className="text-attachment-save"
              disabled={!!saveRequestId || busy || invalidManualModel || (!apiPicker.manual && !!apiPicker.value && !apiPicker.values.includes(apiPicker.value))}
              onClick={applyApiSetting}>Применить</button>}
          </div>
        </dialog>
      )}
      {textAttachment && (
        <dialog ref={textAttachmentDialogRef} className="text-attachment-dialog"
          aria-labelledby={`text-attachment-title-${chatId ?? "main"}`}
          onCancel={(event) => { event.preventDefault(); cancelTextAttachment(); }}>
          <h2 id={`text-attachment-title-${chatId ?? "main"}`}>Текстовое вложение</h2>
          <p>Текст сохранится отдельным файлом .txt и добавится к сообщению.</p>
          <label>
            Имя файла (необязательно)
            <input aria-label="Имя текстового файла" value={textAttachment.name} maxLength={255}
              placeholder="Заметки.txt" disabled={!!textAttachment.uploadId}
              onChange={(event) => updateTextAttachment({ ...textAttachment, name: event.target.value, error: undefined })} />
          </label>
          <label>
            Текст
            <textarea aria-label="Текст вложения" autoFocus rows={14} value={textAttachment.text}
              readOnly={!!textAttachment.uploadId}
              onChange={(event) => updateTextAttachment({ ...textAttachment, text: event.target.value, error: undefined })} />
          </label>
          {textAttachment.error && <div className="message-edit-error" role="alert">{textAttachment.error}</div>}
          {textAttachment.uploadId && <div role="status">Сохраняю вложение…</div>}
          <div className="text-attachment-actions">
            <button type="button" aria-label="Отмена текстового вложения" onClick={cancelTextAttachment}>Отмена</button>
            <button type="button" aria-label="Сохранить текстовое вложение" className="text-attachment-save"
              disabled={!textAttachment.text.trim() || !!textAttachment.uploadId} onClick={saveTextAttachment}>Сохранить</button>
          </div>
        </dialog>
      )}
      {choice && (choice.kind === "session" || !apiBinding.apiProfileId) && (
        <div className="choice-backdrop" onClick={() => setChoice(null)}>
          <div className="choice-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="choice-title">
              {choice.step === "scope" ? `Где применять: ${choice.value || "по умолчанию"}` : choice.title}
            </div>
            {(choice.step === "scope"
              ? [
                  { label: "Только этот чат", detail: "новый чат начнётся с базовой модели", value: "chat" },
                  { label: "Базовая — для новых чатов", detail: "сохранится в настройках", value: "base" },
                ]
              : choice.items
            ).map((it: { label: string; detail?: string; value: string; current?: boolean }) => (
              <button
                key={it.value + it.label}
                className={`choice-item${it.current ? " current" : ""}`}
                onClick={() => {
                  if (choice.kind === "model" && choice.step === "pick") {
                    setChoice({ ...choice, step: "scope", value: it.value });
                    return;
                  }
                  if (choice.step === "scope") {
                    post({
                      type: "choose",
                      kind: "model",
                      agent: choice.agent,
                      value: choice.value ?? "",
                      scope: it.value === "base" ? "base" : "chat",
                    });
                  } else {
                    if (choice.kind === "session") cancelMessageEdit(false);
                    post({ type: "choose", kind: choice.kind, agent: choice.agent, value: it.value });
                  }
                  setChoice(null);
                }}
              >
                {it.label}
                {it.detail && <span className="choice-detail">{it.detail}</span>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function MultiChatBoard() {
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [archivedProjects, setArchivedProjects] = useState<ProjectInfo[]>([]);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [chats, setChats] = useState<MultiChatDescriptor[]>([]);
  const [focusChatId, setFocusChatId] = useState<string>();
  const lastFocusedRequest = useRef<string | undefined>(undefined);
  const focusTileRef = useRef<HTMLElement>(null);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [compactMode, setCompactMode] = useState(false);
  const [compactPending, setCompactPending] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent<HostToWebview>) => {
      if (event.data.type === "compactMode") {
        setCompactMode(event.data.enabled);
        setCompactPending(event.data.pending ?? false);
        setCompactError(event.data.error ?? null);
        return;
      }
      if (event.data.type !== "multiState") return;
      setProjects(event.data.projects);
      setArchivedProjects(event.data.archivedProjects ?? []);
      setChats(event.data.chats);
      setHasLoaded(true);
      const requested = event.data.focusChatId;
      if (requested && requested !== lastFocusedRequest.current && event.data.chats.some(slot => slot.chatId === requested)) {
        lastFocusedRequest.current = requested;
        setArchiveOpen(false);
        setFocusChatId(requested);
      }
      // Persist only host-confirmed bindings. Transcripts stay in the extension store.
      vscode.setState?.({ version: 1, boardId: event.data.boardId, chats: event.data.chats.map(({ chatId, projectPath, recordId, agent }) => ({ chatId, projectPath, recordId, agent })) });
    };
    window.addEventListener("message", onMessage);
    vscode.postMessage({ type: "multiStateReady", chatIds: [] });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (!focusChatId) return;
    const tile = focusTileRef.current;
    tile?.scrollIntoView({ block: "nearest" });
    tile?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus({ preventScroll: true });
    setFocusChatId(undefined);
  }, [focusChatId]);

  return (
    <div className={`multi-chat-board${compactMode ? " is-compact" : ""}`}>
      <header className="multi-chat-toolbar">
        <strong>Agent Hub · мультичат</strong>
        <span className="session">{chats.length} чатов</span>
        <button
          className="finish-btn compact-mode-button"
          hidden={REMOTE}
          aria-label={compactMode ? "Выключить компактный режим" : "Включить компактный режим"}
          aria-pressed={compactMode}
          aria-busy={compactPending}
          disabled={compactPending}
          title={compactMode
            ? "Вернуть обычный вид. Также можно нажать Esc два раза"
            : "Уменьшить отступы и освободить место под чаты через Zen Mode VS Code"}
          onClick={() => {
            setCompactPending(true);
            setCompactError(null);
            vscode.postMessage({ type: "setCompactMode", enabled: !compactMode });
          }}
        >
          {compactMode ? "⤡ Обычный вид" : "⤢ Больше места"}
        </button>
        <button className="finish-btn" onClick={() => setArchiveOpen((open) => !open)}>
          {archiveOpen ? "← К чатам" : `📦 Архив${archivedProjects.length ? ` (${archivedProjects.length})` : ""}`}
        </button>
        <button className="finish-btn" onClick={() => vscode.postMessage({ type: "createChat" })}>
          ＋ Чат
        </button>
      </header>
      {compactError && <div className="compact-mode-error" role="alert">{compactError}</div>}
      {archiveOpen && (
        <main className="feed settings">
          <ProjectArchiveList projects={archivedProjects} onRestore={(path) => vscode.postMessage({ type: "restoreProject", path })} />
        </main>
      )}
      {chats.length === 0 ? (
        !archiveOpen && <div className="empty">{hasLoaded ? "Нет открытых чатов. Нажмите «＋ Чат»." : "Загружаю чаты…"}</div>
      ) : (
        <main
          className="multi-chat-grid"
          hidden={archiveOpen}
          data-count={chats.length}
          data-many-chats={chats.length > 4 || undefined}
          aria-label="Независимые чаты Agent Hub"
        >
          {chats.map((slot) => {
            const project = [...projects, ...archivedProjects].find((item) => projectKey(item) === slot.projectPath);
            return (
              <section className="multi-chat-tile" key={slot.chatId} ref={slot.chatId === focusChatId ? focusTileRef : undefined}>
                <header className="multi-chat-tile-header">
                  <div className="multi-chat-tile-heading">
                    <span className="multi-chat-tile-title" title={`${project?.name ?? "Проект"} · ${slot.title}`}>
                      {project?.name ?? "Проект"} · {slot.apiProfileName ?? (slot.agent === "claude" ? "Claude" : "GPT (Codex)")}
                    </span>
                    <ServerAddress host={project?.serverHost} />
                  </div>
                  <button
                    className="finish-btn"
                    title="Убрать чат с доски"
                    aria-label={`Убрать чат проекта ${project?.name ?? ""}`}
                    onClick={() => vscode.postMessage({ type: "removeChat", chatId: slot.chatId })}
                  >
                    ×
                  </button>
                </header>
                <div className="multi-chat-tile-body">
                  {project?.archive ? (
                    <div className="archived-chat-placeholder">
                      <strong>📦 Проект в архиве</strong>
                      <span>{project.archive.path}</span>
                      <button className="finish-btn" onClick={() => vscode.postMessage({ type: "restoreProject", path: projectKey(project) })}>
                        ↶ Восстановить проект
                      </button>
                    </div>
                  ) : <ChatTile
                    boardArchiveOpen={archiveOpen}
                    key={slot.chatId}
                    chatId={slot.chatId}
                    initialProjectPath={slot.projectPath}
                    initialRecordId={slot.recordId}
                    initialAgent={slot.agent}
                    initialApiProfileId={slot.apiProfileId}
                    initialApiProfileName={slot.apiProfileName}
                    initialApiProfileModel={slot.apiProfileModel}
                    initialApiProfileEffort={slot.apiProfileEffort}
                  />}
                </div>
              </section>
            );
          })}
        </main>
      )}
    </div>
  );
}

export function App() {
  return IN_MULTI_PANEL ? <MultiChatBoard /> : <ChatTile />;
}
