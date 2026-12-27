import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { z } from "zod";
import type {
  ActiveInvite,
  AttachmentMeta,
  DropMessage,
  DropState,
  MessageKind,
  RecentThread,
  rpcContract,
} from "./server";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const MAX_CLIENT_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB

interface StagedAttachment {
  name: string;
  mimeType: string;
  sizeBytes: number;
  base64: string;
  previewUrl: string | null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function blobUrl(att: AttachmentMeta, download = false): string {
  const params = new URLSearchParams({
    id: att.blobId,
    name: att.name,
    mime: att.mimeType,
  });
  if (download) params.set("download", "1");
  return `/api/v1/plugins/bb-drop/http/blob?${params.toString()}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
    reader.readAsDataURL(file);
  });
}

function useUnreadBadge(): { count: number; label: string } | null {
  const rpc = useRpc<typeof rpcContract>();
  const [unread, setUnread] = useState(0);

  const refresh = useCallback(() => {
    rpc
      .call("state_get")
      .then((s) => setUnread(s.unreadCount))
      .catch(() => {});
  }, [rpc]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useRealtime("drop-updated", (payload) => {
    if (
      payload &&
      typeof payload === "object" &&
      "unreadCount" in payload &&
      typeof (payload as { unreadCount?: unknown }).unreadCount === "number"
    ) {
      setUnread((payload as { unreadCount: number }).unreadCount);
    } else {
      refresh();
    }
  });

  return unread > 0 ? { count: unread, label: `${unread} непрочитанных` } : null;
}

function KindBadge({ kind }: { kind: MessageKind }) {
  if (kind === "note") return null;
  const label =
    kind === "command"
      ? "Команда / Промпт"
      : kind === "agent-reply"
        ? "Ответ агента"
        : "Файл";
  return (
    <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
      {label}
    </span>
  );
}

function PairingView({
  initialRelayUrl,
  initialDisplayName,
  onConnected,
}: {
  initialRelayUrl: string;
  initialDisplayName: string;
  onConnected: (invite?: ActiveInvite) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [mode, setMode] = useState<"join" | "create">("join");
  const [displayName, setDisplayName] = useState(initialDisplayName || "");
  const [relayUrl, setRelayUrl] = useState(initialRelayUrl || "");
  const [codeOrInvite, setCodeOrInvite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const looksLikeFullInvite = /^bbdrop:\/\//i.test(codeOrInvite.trim());

  const handleJoin = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const trimmedRelay = relayUrl.trim();
      await rpc.call("room_join", {
        codeOrInvite: codeOrInvite.trim(),
        ...(!looksLikeFullInvite && trimmedRelay ? { relayUrl: trimmedRelay } : {}),
        displayName: displayName.trim() || "Partner",
      });
      toast.success("Подключено к комнате BB Drop");
      onConnected();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await rpc.call("room_create", {
        relayUrl: relayUrl.trim(),
        displayName: displayName.trim() || "Me",
      });
      toast.success("Комната создана! Передайте 6-значный код второму участнику.");
      onConnected(res.invite);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="flex items-center gap-2.5">
          <div className="flex size-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Icon name="Sent" className="size-4" />
          </div>
          <div>
            <h1 className="text-base font-semibold text-foreground">BB Drop</h1>
            <p className="text-xs text-muted-foreground">
              Шифрованный обмен скриншотами, командами, промптами и файлами между двумя BB IDE
            </p>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
          <button
            type="button"
            onClick={() => {
              setMode("join");
              setError(null);
            }}
            className={cn(
              "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
              mode === "join"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Войти по коду
          </button>
          <button
            type="button"
            onClick={() => {
              setMode("create");
              setError(null);
            }}
            className={cn(
              "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
              mode === "create"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Создать комнату
          </button>
        </div>

        {mode === "join" ? (
          <form onSubmit={handleJoin} className="mt-4 space-y-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                6-значный код или строка приглашения
              </label>
              <Input
                value={codeOrInvite}
                onChange={(e) => setCodeOrInvite(e.target.value)}
                placeholder="bbdrop://482917@https://... или 482-917"
                autoFocus
              />
            </div>

            {!looksLikeFullInvite ? (
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">
                  Relay URL (если вводите только 6 цифр)
                </label>
                <Input
                  value={relayUrl}
                  onChange={(e) => setRelayUrl(e.target.value)}
                  placeholder="https://bb-drop-relay.your-name.workers.dev"
                />
              </div>
            ) : null}

            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">Ваше имя</label>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Например: Мама"
              />
            </div>

            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}

            <Button
              type="submit"
              className="w-full"
              disabled={busy || !codeOrInvite.trim()}
            >
              {busy ? "Подключаемся…" : "Подключиться"}
            </Button>
          </form>
        ) : (
          <form onSubmit={handleCreate} className="mt-4 space-y-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Cloudflare Relay URL
              </label>
              <Input
                value={relayUrl}
                onChange={(e) => setRelayUrl(e.target.value)}
                placeholder="https://bb-drop-relay.your-name.workers.dev"
                autoFocus
              />
              <p className="text-[11px] text-muted-foreground">
                Задеплойте <code>relay/</code> на Cloudflare Workers Free (0 ₽, без карты) и вставьте его URL.
              </p>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">Ваше имя</label>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Например: Сын"
              />
            </div>

            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}

            <Button
              type="submit"
              className="w-full"
              disabled={busy || !relayUrl.trim()}
            >
              {busy ? "Создаём комнату…" : "Создать комнату и получить код"}
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}

function DropPage() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();

  const [state, setState] = useState<DropState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [kind, setKind] = useState<MessageKind>("note");
  const [staged, setStaged] = useState<StagedAttachment | null>(null);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);

  // Dialogs
  const [inviteModal, setInviteModal] = useState<ActiveInvite | null>(null);
  const [inviteLoading, setInviteLoading] = useState(false);
  const [lightboxAtt, setLightboxAtt] = useState<AttachmentMeta | null>(null);
  const [threadPickerMsg, setThreadPickerMsg] = useState<DropMessage | null>(null);
  const [recentThreads, setRecentThreads] = useState<RecentThread[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editName, setEditName] = useState("");

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const refetch = useCallback(() => {
    rpc
      .call("state_get")
      .then((next) => {
        setState(next);
        setLoadError(null);
        if (next.configured && next.unreadCount > 0) {
          rpc.call("messages_mark_read").catch(() => {});
        }
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : String(err));
      });
  }, [rpc]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  useRealtime("drop-updated", refetch);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [state?.messages.length]);

  const stageFile = useCallback(async (file: File) => {
    if (file.size > MAX_CLIENT_FILE_BYTES) {
      toast.error("Файл слишком большой (максимум 20 МБ)");
      return;
    }
    const base64 = await fileToBase64(file);
    const mimeType = file.type || "application/octet-stream";
    const isImage = mimeType.startsWith("image/");
    const previewUrl = isImage ? `data:${mimeType};base64,${base64}` : null;
    const defaultName =
      file.name || (isImage ? `screenshot-${Date.now()}.png` : `file-${Date.now()}.bin`);
    setStaged({
      name: defaultName,
      mimeType,
      sizeBytes: file.size,
      base64,
      previewUrl,
    });
  }, []);

  const handlePaste = useCallback(
    (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void stageFile(file);
            return;
          }
        }
      }
    },
    [stageFile],
  );

  const handleDrop = useCallback(
    (e: DragEvent) => {
      e.preventDefault();
      setDragging(false);
      const file = e.dataTransfer.files?.[0];
      if (file) {
        void stageFile(file);
      }
    },
    [stageFile],
  );

  const handleSend = async (e?: FormEvent) => {
    e?.preventDefault();
    if (sending) return;
    if (!text.trim() && !staged) return;
    setSending(true);
    try {
      const effectiveKind: MessageKind =
        kind === "note" && staged && !staged.previewUrl && !text.trim() ? "file" : kind;
      await rpc.call("messages_send", {
        kind: effectiveKind,
        text: text.trim(),
        ...(staged
          ? {
              attachment: {
                name: staged.name,
                mimeType: staged.mimeType,
                base64: staged.base64,
              },
            }
          : {}),
      });
      setText("");
      setStaged(null);
      if (kind === "command") setKind("note");
      refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const openInvite = async () => {
    setInviteLoading(true);
    try {
      const invite = await rpc.call("room_invite");
      setInviteModal(invite);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setInviteLoading(false);
    }
  };

  const handleToNewThread = async (msg: DropMessage) => {
    setActionBusyId(msg.id);
    try {
      const { threadId } = await rpc.call("message_to_new_thread", {
        messageId: msg.id,
      });
      toast.success("Тред создан и запущен");
      navigate.toThread(threadId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusyId(null);
    }
  };

  const openThreadPicker = async (msg: DropMessage) => {
    setThreadPickerMsg(msg);
    setThreadsLoading(true);
    try {
      const res = await rpc.call("threads_list_recent");
      setRecentThreads(res.threads);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setThreadsLoading(false);
    }
  };

  const handleSendToExistingThread = async (threadId: string) => {
    if (!threadPickerMsg) return;
    setActionBusyId(threadPickerMsg.id);
    try {
      await rpc.call("message_to_existing_thread", {
        messageId: threadPickerMsg.id,
        threadId,
      });
      toast.success("Отправлено в выбранный тред");
      setThreadPickerMsg(null);
      navigate.toThread(threadId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusyId(null);
    }
  };

  const handleSaveToDisk = async (msg: DropMessage) => {
    try {
      const { savedPath } = await rpc.call("message_save_to_disk", {
        messageId: msg.id,
      });
      toast.success(`Сохранено: ${savedPath}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const copyText = (value: string, label = "Скопировано") => {
    navigator.clipboard
      .writeText(value)
      .then(() => toast.success(label))
      .catch(() => toast.error("Не удалось скопировать"));
  };

  const syncStatus = useMemo(() => {
    if (!state) return "";
    if (state.syncError) return `Ошибка синхронизации: ${state.syncError}`;
    if (state.lastSyncAt) return `Синхронизировано в ${formatTime(state.lastSyncAt)}`;
    return "Ожидание синхронизации…";
  }, [state]);

  if (loadError) {
    return (
      <div className="flex h-full flex-1 items-center justify-center p-6">
        <div className="rounded-lg border border-destructive/40 bg-card p-4 text-sm text-destructive">
          {loadError}
        </div>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="flex h-full flex-1 items-center justify-center text-sm text-muted-foreground">
        Загрузка BB Drop…
      </div>
    );
  }

  if (!state.configured) {
    return (
      <PairingView
        initialRelayUrl={state.relayUrl}
        initialDisplayName={state.displayName}
        onConnected={(invite) => {
          refetch();
          if (invite) setInviteModal(invite);
        }}
      />
    );
  }

  return (
    <div
      className="relative flex h-full min-h-0 flex-1 flex-col bg-background"
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={handleDrop}
    >
      {dragging ? (
        <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-background/90 backdrop-blur-xs">
          <div className="flex flex-col items-center gap-2 text-sm font-medium text-primary">
            <Icon name="FileAttachment" className="size-7" />
            <span>Отпустите файл или скриншот, чтобы прикрепить</span>
          </div>
        </div>
      ) : null}

      {/* Header */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              state.syncError ? "bg-amber-500" : "bg-emerald-500",
            )}
            title={syncStatus}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-semibold text-foreground">
                BB Drop
              </span>
              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                E2EE
              </span>
            </div>
            <p className="truncate text-[11px] text-muted-foreground" title={syncStatus}>
              Вы: {state.displayName} · {syncStatus}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void openInvite()}
            disabled={inviteLoading}
          >
            <Icon name="Lock" className="size-3.5" />
            <span className="hidden sm:inline">Код 6 цифр</span>
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            aria-label="Синхронизировать сейчас"
            onClick={() => {
              rpc
                .call("messages_sync_now")
                .then(() => refetch())
                .catch((err) => toast.error(String(err)));
            }}
          >
            <Icon name="RotateCcw" className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            aria-label="Настройки комнаты"
            onClick={() => {
              setEditName(state.displayName);
              setSettingsOpen(true);
            }}
          >
            <Icon name="Settings" className="size-4" />
          </Button>
        </div>
      </header>

      {/* Feed */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          {state.messages.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
              <p className="text-sm font-medium text-foreground">Канал готов к работе</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Нажмите <code>Cmd+V</code> / <code>Ctrl+V</code> со скриншотом, перетащите файл
                (<code>.md</code>, документ, картинку) или напишите команду ниже.
              </p>
            </div>
          ) : (
            state.messages.map((msg) => {
              const isBusy = actionBusyId === msg.id;
              return (
                <div
                  key={msg.id}
                  className={cn(
                    "flex flex-col",
                    msg.isMine ? "items-end" : "items-start",
                  )}
                >
                  <div
                    className={cn(
                      "w-full max-w-[88%] rounded-xl border p-3 shadow-2xs sm:max-w-[78%]",
                      msg.isMine
                        ? "border-primary/25 bg-primary/5"
                        : "border-border bg-card",
                    )}
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {msg.senderName}
                        </span>
                        <KindBadge kind={msg.kind} />
                      </div>
                      <span className="text-[11px] text-muted-foreground">
                        {formatTime(msg.createdAt)}
                      </span>
                    </div>

                    {msg.attachment ? (
                      msg.attachment.isImage ? (
                        <button
                          type="button"
                          onClick={() => setLightboxAtt(msg.attachment)}
                          className="mb-2 block overflow-hidden rounded-lg border border-border bg-muted/40 transition-opacity hover:opacity-95"
                        >
                          <img
                            src={blobUrl(msg.attachment, false)}
                            alt={msg.attachment.name}
                            className="max-h-72 max-w-full object-contain"
                            loading="lazy"
                          />
                        </button>
                      ) : (
                        <div className="mb-2 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Icon name="FileText" className="size-4 shrink-0 text-muted-foreground" />
                            <div className="min-w-0">
                              <div className="truncate text-xs font-medium text-foreground">
                                {msg.attachment.name}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {formatBytes(msg.attachment.sizeBytes)}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <a
                              href={blobUrl(msg.attachment, true)}
                              download={msg.attachment.name}
                              className="inline-flex h-7 items-center rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground hover:bg-accent"
                            >
                              Скачать
                            </a>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() => void handleSaveToDisk(msg)}
                            >
                              В Downloads
                            </Button>
                          </div>
                        </div>
                      )
                    ) : null}

                    {msg.text ? (
                      msg.kind === "command" ? (
                        <pre className="overflow-x-auto rounded-lg border border-border bg-muted/60 p-2.5 font-mono text-xs whitespace-pre-wrap text-foreground">
                          {msg.text}
                        </pre>
                      ) : (
                        <div className="text-sm whitespace-pre-wrap break-words text-foreground">
                          {msg.text}
                        </div>
                      )
                    ) : null}

                    {/* BB IDE Killer Actions */}
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        disabled={isBusy}
                        onClick={() => void handleToNewThread(msg)}
                      >
                        <Icon name="Bot" className="size-3.5" />
                        {msg.kind === "command"
                          ? "Выполнить через агента"
                          : "В новый тред"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                        disabled={isBusy}
                        onClick={() => void openThreadPicker(msg)}
                      >
                        <Icon name="MessageSquarePlus" className="size-3" />
                        В тред…
                      </Button>
                      {msg.text ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                          onClick={() => copyText(msg.text)}
                        >
                          <Icon name="Copy" className="size-3" />
                          Копировать
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })
          )}
          <div ref={feedEndRef} />
        </div>
      </div>

      {/* Composer */}
      <form
        onSubmit={handleSend}
        onPaste={handlePaste}
        className="shrink-0 border-t border-border bg-card px-2.5 py-2 sm:px-4 sm:py-3"
      >
        <div className="mx-auto w-full max-w-3xl space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setKind("note")}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  kind === "note"
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted text-muted-foreground hover:text-foreground",
                )}
              >
                Сообщение
              </button>
              <button
                type="button"
                onClick={() => setKind("command")}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  kind === "command"
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted text-muted-foreground hover:text-foreground",
                )}
              >
                Команда / Промпт
              </button>
            </div>
            <span className="hidden text-[11px] text-muted-foreground sm:inline">
              Cmd/Ctrl+V для скриншота · Drag &amp; Drop для файлов
            </span>
          </div>

          {staged ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-2.5 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                {staged.previewUrl ? (
                  <img
                    src={staged.previewUrl}
                    alt={staged.name}
                    className="size-10 rounded object-cover"
                  />
                ) : (
                  <Icon name="Paperclip" className="size-4 text-muted-foreground" />
                )}
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">
                    {staged.name}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {formatBytes(staged.sizeBytes)}
                  </div>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                onClick={() => setStaged(null)}
                aria-label="Убрать вложение"
              >
                <Icon name="X" className="size-4" />
              </Button>
            </div>
          ) : null}

          <div className="flex items-end gap-1.5 sm:gap-2">
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void stageFile(file);
                e.target.value = "";
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-9 shrink-0"
              aria-label="Прикрепить файл или скриншот"
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="Paperclip" className="size-4" />
            </Button>

            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={1}
              placeholder={
                kind === "command"
                  ? "Команда или промпт…"
                  : "Сообщение или скриншот…"
              }
              className={cn(
                "min-h-[38px] max-h-32 min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-3 py-2 text-base leading-5 text-foreground placeholder:text-muted-foreground touch-manipulation focus:outline-none focus:ring-2 focus:ring-ring sm:text-sm",
                kind === "command" && "font-mono sm:text-xs",
              )}
            />

            <Button
              type="submit"
              size="icon"
              className="size-9 shrink-0"
              aria-label="Отправить"
              disabled={sending || (!text.trim() && !staged)}
            >
              <Icon name="Sent" className="size-4" />
            </Button>
          </div>
        </div>
      </form>

      {/* Invite 6-digit code Dialog */}
      <Dialog
        open={inviteModal !== null}
        onOpenChange={(open) => {
          if (!open) setInviteModal(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Код для подключения второй BB IDE</DialogTitle>
            <DialogDescription>
              Одноразовый код действует 10 минут. Передайте строку приглашения — второму участнику
              не придётся вводить адрес сервера вручную.
            </DialogDescription>
          </DialogHeader>
          {inviteModal ? (
            <div className="space-y-4">
              <div className="rounded-xl border border-border bg-muted/50 py-5 text-center">
                <div className="font-mono text-3xl font-bold tracking-widest text-foreground">
                  {inviteModal.formattedCode}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2"
                  onClick={() => copyText(inviteModal.formattedCode, "Код скопирован")}
                >
                  <Icon name="Copy" className="size-3.5" />
                  Скопировать 6 цифр
                </Button>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">
                  Строка приглашения в 1 вставку (рекомендуется для мамы):
                </label>
                <div className="flex gap-2">
                  <Input readOnly value={inviteModal.inviteString} className="font-mono text-base sm:text-xs" />
                  <Button
                    type="button"
                    onClick={() =>
                      copyText(inviteModal.inviteString, "Строка приглашения скопирована")
                    }
                  >
                    Копировать
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Image Lightbox */}
      <Dialog
        open={lightboxAtt !== null}
        onOpenChange={(open) => {
          if (!open) setLightboxAtt(null);
        }}
      >
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle className="truncate">{lightboxAtt?.name}</DialogTitle>
          </DialogHeader>
          {lightboxAtt ? (
            <div className="flex flex-col items-center gap-3">
              <img
                src={blobUrl(lightboxAtt, false)}
                alt={lightboxAtt.name}
                className="max-h-[75vh] max-w-full rounded-lg object-contain"
              />
              <a
                href={blobUrl(lightboxAtt, true)}
                download={lightboxAtt.name}
                className="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs font-medium hover:bg-accent"
              >
                Скачать оригинал ({formatBytes(lightboxAtt.sizeBytes)})
              </a>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Send to existing thread picker */}
      <Dialog
        open={threadPickerMsg !== null}
        onOpenChange={(open) => {
          if (!open) setThreadPickerMsg(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Отправить в существующий тред</DialogTitle>
            <DialogDescription>
              Текст и вложение будут отправлены напрямую в выбранный тред агенту.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-72 space-y-1.5 overflow-y-auto">
            {threadsLoading ? (
              <p className="py-4 text-center text-xs text-muted-foreground">Загрузка тредов…</p>
            ) : recentThreads.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                Нет активных тредов. Используйте «В новый тред».
              </p>
            ) : (
              recentThreads.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => void handleSendToExistingThread(t.id)}
                  className="flex w-full items-center justify-between rounded-lg border border-border px-3 py-2 text-left text-xs transition-colors hover:bg-accent"
                >
                  <span className="truncate font-medium text-foreground">{t.title}</span>
                  <span className="ml-2 shrink-0 text-[11px] text-muted-foreground">
                    {t.status}
                  </span>
                </button>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Room Settings Dialog */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Настройки BB Drop</DialogTitle>
            <DialogDescription>
              Комната: <code>{state.roomId}</code>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Ваше имя</label>
              <div className="flex gap-2">
                <Input
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  placeholder="Имя в чате"
                />
                <Button
                  type="button"
                  onClick={() => {
                    rpc
                      .call("profile_update", { displayName: editName.trim() || "Me" })
                      .then(() => {
                        toast.success("Имя обновлено");
                        setSettingsOpen(false);
                        refetch();
                      })
                      .catch((err) => toast.error(String(err)));
                  }}
                >
                  Сохранить
                </Button>
              </div>
            </div>

            <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
              <div>
                <strong>Relay:</strong> {state.relayUrl}
              </div>
            </div>

            <div className="flex justify-end border-t border-border pt-3">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => {
                  rpc
                    .call("room_leave", { clearHistory: false })
                    .then(() => {
                      toast.success("Отключено от комнаты");
                      setSettingsOpen(false);
                      refetch();
                    })
                    .catch((err) => toast.error(String(err)));
                }}
              >
                Отключиться от комнаты
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "bb-drop",
    title: "BB Drop",
    icon: "Sent",
    path: "drop",
    component: DropPage,
    experimental_useBadge: useUnreadBadge,
  });

  // 1-click "Send to BB Drop" right on any chat message or selected text in a BB thread
  app.slots.messageAction({
    id: "send-to-bb-drop",
    title: "Отправить в BB Drop",
    icon: "Sent",
    async run({ message, selectedText, sdk }) {
      const text = (selectedText || message.text || "").trim();
      if (!text) {
        toast.error("В этом сообщении нет текста для отправки");
        return;
      }
      try {
        await sdk.plugins.callRpc({
          pluginId: "bb-drop",
          method: "messages_send",
          input: {
            kind: message.role === "assistant" ? "agent-reply" : "command",
            text,
          },
          outputSchema: z.unknown(),
        });
        toast.success("Отправлено в BB Drop");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
  });
});
