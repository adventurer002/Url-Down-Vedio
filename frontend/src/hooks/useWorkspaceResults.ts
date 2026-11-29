import { useAuth } from "../stores/auth";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { normalizeError, type ApiError } from "../api/client";
import type {
  AIResult,
  MindMapResult,
  SummaryResult,
  TranscriptResult,
} from "../types/api";
import { useWorkspaceStore, useWorkspaceValue } from "./useWorkspace";

type Bundle = {
  transcript?: TranscriptResult;
  summary?: SummaryResult;
  mindmap?: MindMapResult;
  summaryId?: string;
};
type ResultSelection = "all" | "text" | "summary" | "mindmap";

export function useWorkspaceResults(
  videoKey: string,
  requestedTranscript?: string | null,
  requestedResult?: string | null,
  selection: ResultSelection = "all",
) {
  const store = useWorkspaceStore(),
    auth = useAuth();
  const identity = auth.user?.id || "";
  const ownerKey = [
    identity,
    videoKey,
    requestedTranscript || "",
    requestedResult || "",
  ].join(":");
  const [owner, setOwner] = useState(ownerKey),
    [bundle, setBundle] = useState<Bundle>({});
  const [pending, setPending] = useState<Bundle>(),
    [error, setError] = useState<ApiError | null>(null);
  const [attempt, setAttempt] = useState(0),
    [loading, setLoading] = useState(false);
  const current = useRef<Bundle>({}),
    cache = useRef(new Map<string, AIResult | TranscriptResult>());
  const signature = useWorkspaceValue((workspace) =>
    JSON.stringify({
      saved: workspace.findContent(videoKey)?.results,
      tasks: workspace.tasks
        .filter((task) => task.videoKey === videoKey)
        .map((task) => [
          task.id,
          task.event.status,
          task.snapshot?.result_payload,
        ]),
    }),
  );
  useEffect(() => {
    setOwner(ownerKey);
    cache.current.clear();
    current.current = {};
    setBundle({});
    setPending(undefined);
    setError(null);
  }, [ownerKey]);
  useEffect(() => {
    if (auth.restoring || auth.restoreError) return;
    let disposed = false;
    const controller = new AbortController();
    function publish(next: Bundle) {
      if (disposed) return;
      const previous = current.current;
      const changed =
        (previous.transcript &&
          next.transcript &&
          previous.transcript.id !== next.transcript.id) ||
        (previous.summary &&
          next.summary &&
          previous.summary.id !== next.summary.id) ||
        (previous.mindmap &&
          next.mindmap &&
          previous.mindmap.id !== next.mindmap.id);
      if (changed) {
        setPending(
          previous.transcript?.id === next.transcript?.id
            ? { ...previous, ...next }
            : next,
        );
        return;
      }
      const combined = { ...previous, ...next };
      current.current = combined;
      setBundle(combined);
    }
    async function result(id: string) {
      let value = cache.current.get(id) as AIResult | undefined;
      if (!value) {
        value = await api.result(id, controller.signal);
        if (!disposed) cache.current.set(id, value);
      }
      return value;
    }
    async function transcript(id: string) {
      let value = cache.current.get(id) as TranscriptResult | undefined;
      if (!value) {
        value = await api.transcript(id, controller.signal);
        if (!disposed) cache.current.set(id, value);
      }
      return value;
    }
    async function load() {
      setError(null);
      setLoading(true);
      try {
        const completed = store.tasks.filter(
          (task) =>
            task.videoKey === videoKey &&
            task.event.status === "completed" &&
            !["ai_question", "ai_clip_plan", "clips_export"].includes(
              task.kind,
            ),
        );
        const saved = store.findContent(videoKey)?.results;
        const explicit = requestedResult
          ? await result(requestedResult)
          : undefined;
        const directTarget =
          requestedTranscript ||
          explicit?.transcript_id ||
          completed.find((task) => task.snapshot?.result_payload?.transcript_id)
            ?.snapshot?.result_payload?.transcript_id ||
          saved?.transcriptId;
        const references = [
          ...new Set(
            [
              requestedResult,
              ...completed.flatMap((task) => [
                task.snapshot?.result_payload?.result_id,
                task.snapshot?.result_payload?.summary_result_id,
              ]),
              saved?.summaryId,
              saved?.mindmapId,
            ].filter((id): id is string => !!id),
          ),
        ];
        const fallback =
          !directTarget && references.length
            ? await result(references[0])
            : undefined;
        const target = directTarget || fallback?.transcript_id;
        if (disposed || !target) return;
        const text = await transcript(target);
        if (disposed) return;
        if (
          !current.current.transcript ||
          current.current.transcript.id === target
        )
          publish({ transcript: text });
        const next: Bundle = {
          transcript: text,
          summaryId:
            fallback?.result_type === "summary" ? fallback.id : undefined,
        };
        const language = explicit?.output_language;
        const kinds = new Map<string, AIResult["result_type"]>();
        if (saved?.summaryId) kinds.set(saved.summaryId, "summary");
        if (saved?.mindmapId) kinds.set(saved.mindmapId, "mindmap");
        for (const task of completed) {
          const payload = task.snapshot?.result_payload;
          if (!payload) continue;
          if (payload.summary_result_id)
            kinds.set(payload.summary_result_id, "summary");
          const kind =
            payload.result_type ||
            (task.kind === "ai_summary"
              ? "summary"
              : task.kind === "ai_mindmap"
                ? "mindmap"
                : undefined);
          if (kind && payload.result_id) kinds.set(payload.result_id, kind);
          if (
            payload.transcript_id === target &&
            (!language || payload.result_id === explicit?.id)
          ) {
            next.summaryId ||=
              payload.summary_result_id ||
              (kind === "summary" ? payload.result_id : undefined);
          }
        }
        if (!language && saved?.transcriptId === target)
          next.summaryId ||= saved.summaryId;
        if (explicit) {
          kinds.set(explicit.id, explicit.result_type);
          if (
            explicit.transcript_id === target &&
            explicit.result_type === "summary"
          )
            next.summaryId = explicit.id;
        }
        for (const id of references) {
          if (disposed) return;
          const known = kinds.get(id);
          if (
            selection === "text" ||
            (selection !== "all" && known && known !== selection)
          )
            continue;
          try {
            const value = await result(id);
            if (
              value.transcript_id !== target ||
              (language && value.output_language !== language)
            )
              continue;
            if (
              value.result_type === "summary" &&
              selection !== "mindmap" &&
              !next.summary
            )
              next.summary = value;
            else if (
              value.result_type === "mindmap" &&
              selection !== "summary" &&
              !next.mindmap
            )
              next.mindmap = value;
          } catch (cause) {
            if (!disposed) setError(normalizeError(cause));
          }
          if (
            (next.summary && selection === "summary") ||
            (next.mindmap && selection === "mindmap") ||
            (next.summary && next.mindmap)
          )
            break;
        }
        if (next.summary) next.summaryId = next.summary.id;
        publish(next);
      } catch (cause) {
        if (!disposed) setError(normalizeError(cause));
      } finally {
        if (!disposed) setLoading(false);
      }
    }
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [
    store,
    videoKey,
    signature,
    attempt,
    ownerKey,
    requestedTranscript,
    requestedResult,
    selection,
    auth.restoring,
    auth.restoreError,
  ]);
  const visible = owner === ownerKey ? bundle : {};
  return {
    ...visible,
    resultError: owner === ownerKey ? error : null,
    loading,
    hasNewResults: owner === ownerKey && !!pending,
    acceptNewResults() {
      if (pending) {
        current.current = pending;
        setBundle(pending);
        setPending(undefined);
      }
    },
    reloadResults() {
      cache.current.clear();
      setAttempt((value) => value + 1);
    },
  };
}
