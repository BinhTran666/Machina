import type {
  AttachmentId,
  Capabilities,
  EventFrame,
  HostSessionSnapshot,
  ModelOption,
  ModelSelection,
  SendMode,
  SessionError,
  SessionScope,
  TurnRef,
} from "../../../bindings/bindings";
import type { ChatReply } from "../session-contract";
import type { DraftSelection, LiveConnectionStatus, SessionSnapshot } from "./live-session-types";

export type LiveChatAction =
  | {
      readonly type: "ensure_session";
      readonly scope: SessionScope;
      readonly connectionStatus?: LiveConnectionStatus | undefined;
      readonly capabilities?: Capabilities | undefined;
      readonly model?: ModelSelection | null | undefined;
      readonly modelOptions?: readonly ModelOption[] | undefined;
    }
  | {
      readonly type: "set_connection_status";
      readonly scope: SessionScope;
      readonly status: LiveConnectionStatus;
      readonly error?: SessionError | null | undefined;
      readonly reason?: string | undefined;
      readonly established?: boolean | undefined;
    }
  | {
      readonly type: "apply_snapshot";
      readonly scope: SessionScope;
      readonly snapshot: SessionSnapshot;
      readonly modelOptions?: readonly ModelOption[] | undefined;
    }
  | { readonly type: "apply_event_frame"; readonly scope: SessionScope; readonly frame: EventFrame }
  | {
      readonly type: "apply_host_snapshot";
      readonly scope: SessionScope;
      readonly snapshot: HostSessionSnapshot;
    }
  | {
      readonly type: "record_rejected_event";
      readonly scope: SessionScope;
      readonly reason: string;
    }
  | {
      readonly type: "mark_stale";
      readonly scope: SessionScope;
      readonly reason: string;
      readonly canResync: boolean;
    }
  | { readonly type: "set_draft"; readonly scope: SessionScope; readonly draft: string }
  | {
      readonly type: "set_draft_selection";
      readonly scope: SessionScope;
      readonly selection: DraftSelection | null;
    }
  | { readonly type: "mark_draft_saved"; readonly scope: SessionScope; readonly draft: string }
  | {
      readonly type: "begin_submit";
      readonly scope: SessionScope;
      readonly turn: TurnRef;
      readonly mode: SendMode;
      readonly text: string;
      readonly attachments: readonly AttachmentId[];
      readonly clearDraft: boolean;
    }
  | {
      readonly type: "submit_failed";
      readonly scope: SessionScope;
      readonly turn: TurnRef;
      readonly mode: SendMode;
      readonly text: string;
      readonly attachments: readonly AttachmentId[];
      readonly error: SessionError;
    }
  | {
      readonly type: "enqueue_follow_up";
      readonly scope: SessionScope;
      readonly id: string;
      readonly text: string;
      readonly attachments: readonly AttachmentId[];
      readonly clearDraft: boolean;
    }
  | {
      readonly type: "mark_queue_item_submitting";
      readonly scope: SessionScope;
      readonly id: string;
      readonly turn: TurnRef;
    }
  | {
      readonly type: "queue_item_submit_failed";
      readonly scope: SessionScope;
      readonly id: string;
      readonly turn?: TurnRef | undefined;
      readonly error: SessionError;
    }
  | { readonly type: "pause_queue"; readonly scope: SessionScope; readonly reason: string }
  | { readonly type: "resume_queue"; readonly scope: SessionScope }
  | { readonly type: "remove_queued_follow_up"; readonly scope: SessionScope; readonly id: string }
  | { readonly type: "restore_queued_follow_up"; readonly scope: SessionScope; readonly id: string }
  | { readonly type: "set_stop_pending"; readonly scope: SessionScope; readonly pending: boolean }
  | {
      readonly type: "mark_reply_submitting";
      readonly scope: SessionScope;
      readonly reply: ChatReply;
    }
  | {
      readonly type: "reply_submit_failed";
      readonly scope: SessionScope;
      readonly reply: ChatReply;
      readonly error: SessionError;
    }
  | { readonly type: "expire_pending"; readonly scope: SessionScope; readonly reason?: string }
  | {
      readonly type: "model_selected";
      readonly scope: SessionScope;
      readonly model: ModelSelection;
    }
  | {
      readonly type: "record_unsupported";
      readonly scope: SessionScope;
      readonly action: string;
      readonly reason: string;
    }
  | { readonly type: "restore_uncertain_draft"; readonly scope: SessionScope }
  | { readonly type: "dismiss_notice"; readonly scope: SessionScope }
  | {
      readonly type: "disconnect_session";
      readonly scope: SessionScope;
      readonly reason?: string | undefined;
    };
