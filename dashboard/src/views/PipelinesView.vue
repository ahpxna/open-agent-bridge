<template>
  <div class="app-shell">
    <AppHeader />
    <main class="app-frame pipeline-frame">
      <div class="pipeline-content">
        <div class="pipeline-topbar">
          <div class="panel-heading">
            <span class="panel-label">Pipeline runs</span>
            <span class="panel-sublabel">Live progress across pieces, tests, and reviews</span>
          </div>
          <div class="pipeline-run-picker">
            <label for="pipeline-run">Run</label>
            <select id="pipeline-run" v-model="selectedRunId" :disabled="runs.length === 0" @change="loadSelectedRun">
              <option v-for="run in runs" :key="run.runId" :value="run.runId">
                {{ run.runId }} · {{ formatTime(run.updatedAt) }}
              </option>
            </select>
          </div>
        </div>

        <div class="pipeline-counts">
          <article class="pipeline-count pipeline-count--ready">
            <span>Ready</span>
            <strong>{{ readyCount }}</strong>
          </article>
          <article class="pipeline-count pipeline-count--stuck">
            <span>Stuck</span>
            <strong>{{ stuckCount }}</strong>
          </article>
          <article class="pipeline-count pipeline-count--active">
            <span>In progress</span>
            <strong>{{ inProgressCount }}</strong>
          </article>
        </div>

        <p v-if="error" class="pipeline-error" role="alert">{{ error }}</p>
        <div v-if="loading && !selectedState" class="pipeline-empty">
          Loading pipeline runs…
        </div>
        <div v-else-if="!selectedState" class="pipeline-empty">
          {{ runs.length === 0 ? "No pipeline runs found." : "Select a run to inspect its pieces." }}
        </div>
        <div v-else class="pipeline-table-wrap">
          <table class="pipeline-table">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Piece</th>
                <th scope="col">Wave</th>
                <th scope="col">Thread</th>
                <th scope="col">Status</th>
                <th scope="col">Round</th>
                <th scope="col">Pull request</th>
                <th scope="col">New failures</th>
                <th scope="col">Review</th>
                <th scope="col">Last event</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="piece in selectedState.pieces" :key="piece.n">
                <td class="number-cell">{{ piece.n }}</td>
                <td class="piece-title">{{ piece.title }}</td>
                <td>{{ piece.wave }}</td>
                <td class="thread-cell" :title="piece.thread">{{ piece.thread || "—" }}</td>
                <td>
                  <span class="status-badge" :class="`status-badge--${piece.status}`">
                    {{ formatStatus(piece.status) }}
                  </span>
                </td>
                <td class="number-cell">{{ piece.round }} / {{ selectedState.config.maxRounds }}</td>
                <td>
                  <a v-if="piece.prUrl" class="pipeline-pr-link" :href="piece.prUrl" target="_blank" rel="noopener noreferrer">
                    Open PR ↗
                  </a>
                  <span v-else>—</span>
                </td>
                <td class="number-cell">{{ piece.lastTest?.newFailures?.length ?? 0 }}</td>
                <td>
                  <span v-if="piece.lastReview" class="review-verdict" :class="`review-verdict--${piece.lastReview.verdict}`">
                    {{ formatStatus(piece.lastReview.verdict) }}
                  </span>
                  <span v-else>—</span>
                </td>
                <td class="event-time">{{ formatTime(piece.history[piece.history.length - 1]?.at) }}</td>
              </tr>
              <tr v-if="selectedState.pieces.length === 0">
                <td colspan="10" class="pipeline-empty-row">This run has no pieces.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="selectedState" class="pipeline-footer">
          <span>{{ selectedState.pieces.length }} pieces</span>
          <span>Run updated {{ formatTime(selectedState.updatedAt) }}</span>
          <span v-if="selectedState.baseSha" class="base-sha" :title="selectedState.baseSha">
            base {{ selectedState.baseSha.slice(0, 8) }}
          </span>
        </div>
      </div>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import AppHeader from "@/components/layout/AppHeader.vue";

type PieceStatus =
  | "queued"
  | "sent"
  | "pr_open"
  | "testing"
  | "reviewing"
  | "awaiting_review"
  | "fixing"
  | "ready"
  | "stuck"
  | "merged"
  | "error";

interface PipelinePiece {
  n: number;
  title: string;
  wave: number;
  thread: string;
  status: PieceStatus;
  round: number;
  prUrl?: string;
  lastTest?: { newFailures: string[]; at: number; ok: boolean };
  lastReview?: { verdict: "lgtm" | "defects" | "missing"; defects: string[]; at: number };
  history: { at: number; event: string; detail?: string }[];
}

interface PipelineState {
  runId: string;
  updatedAt: number;
  baseSha: string;
  config: { maxRounds: number };
  pieces: PipelinePiece[];
}

interface PipelineRunSummary {
  runId: string;
  updatedAt: number;
  counts: Record<PieceStatus, number>;
}

const runs = ref<PipelineRunSummary[]>([]);
const selectedRunId = ref("");
const selectedState = ref<PipelineState | null>(null);
const loading = ref(true);
const error = ref("");
let pollTimer: ReturnType<typeof setInterval> | undefined;
let refreshInFlight = false;
let selectedRequest = 0;

const pieces = computed(() => selectedState.value?.pieces ?? []);
const readyCount = computed(() => pieces.value.filter((piece) => piece.status === "ready").length);
const stuckCount = computed(() => pieces.value.filter((piece) => piece.status === "stuck").length);
const inProgressCount = computed(() =>
  pieces.value.filter((piece) => !["ready", "stuck", "merged", "error"].includes(piece.status)).length,
);

async function requestJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(payload?.error ?? `Request failed (${response.status})`);
  }
  return await response.json() as T;
}

async function loadSelectedRun(): Promise<void> {
  const runId = selectedRunId.value;
  const requestId = ++selectedRequest;
  if (!runId) {
    selectedState.value = null;
    return;
  }
  try {
    const state = await requestJson<PipelineState>(`/api/pipelines/${encodeURIComponent(runId)}`);
    if (requestId === selectedRequest && runId === selectedRunId.value) {
      selectedState.value = state;
      error.value = "";
    }
  } catch (cause) {
    if (requestId === selectedRequest && runId === selectedRunId.value) {
      selectedState.value = null;
      error.value = cause instanceof Error ? cause.message : "Unable to load this pipeline run";
    }
  }
}

async function refresh(): Promise<void> {
  if (refreshInFlight) return;
  refreshInFlight = true;
  try {
    runs.value = await requestJson<PipelineRunSummary[]>("/api/pipelines");
    if (!runs.value.some((run) => run.runId === selectedRunId.value)) {
      selectedRunId.value = runs.value[0]?.runId ?? "";
    }
    if (selectedRunId.value) {
      await loadSelectedRun();
    } else {
      selectedState.value = null;
      error.value = "";
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "Unable to load pipeline runs";
  } finally {
    loading.value = false;
    refreshInFlight = false;
  }
}

function formatStatus(status: string): string {
  return status.replaceAll("_", " ");
}

function formatTime(timestamp?: number): string {
  if (timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) return "—";
  return new Date(timestamp).toLocaleString();
}

onMounted(() => {
  void refresh();
  pollTimer = setInterval(() => { void refresh(); }, 2_000);
});

onUnmounted(() => {
  if (pollTimer !== undefined) clearInterval(pollTimer);
});
</script>

<style scoped>
.pipeline-frame {
  min-height: calc(100vh - 98px);
  display: flex;
  flex-direction: column;
}

.pipeline-content {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  gap: 18px;
  padding: 22px;
}

.pipeline-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
}

.pipeline-run-picker {
  display: flex;
  align-items: center;
  gap: 10px;
  color: rgba(39, 29, 25, 0.62);
  font-size: 0.82rem;
  font-weight: 700;
}

.pipeline-run-picker select {
  max-width: min(54vw, 420px);
  min-width: 220px;
  border: 1px solid rgba(72, 55, 46, 0.18);
  border-radius: 10px;
  background: rgba(255, 251, 245, 0.9);
  color: var(--text-ink);
  padding: 9px 12px;
  font-size: 0.82rem;
}

.pipeline-run-picker select:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.pipeline-counts {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.pipeline-count {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border: 1px solid rgba(72, 55, 46, 0.12);
  border-radius: 16px;
  background: rgba(255, 251, 245, 0.72);
  color: rgba(39, 29, 25, 0.62);
  font-size: 0.82rem;
  font-weight: 700;
}

.pipeline-count strong {
  font-size: 1.35rem;
  color: var(--text-ink);
  font-variant-numeric: tabular-nums;
}

.pipeline-count--ready strong {
  color: #237448;
}

.pipeline-count--stuck strong {
  color: #a43b32;
}

.pipeline-count--active strong {
  color: #8a5a12;
}

.pipeline-error {
  margin: 0;
  padding: 10px 14px;
  border: 1px solid rgba(164, 59, 50, 0.24);
  border-radius: 10px;
  background: rgba(255, 140, 124, 0.12);
  color: #8c3029;
  font-size: 0.84rem;
}

.pipeline-empty {
  padding: 54px 20px;
  border: 1px dashed rgba(72, 55, 46, 0.2);
  border-radius: 18px;
  color: rgba(39, 29, 25, 0.56);
  text-align: center;
}

.pipeline-table-wrap {
  min-height: 0;
  overflow: auto;
  border: 1px solid rgba(72, 55, 46, 0.12);
  border-radius: 16px;
  background: rgba(255, 251, 245, 0.74);
}

.pipeline-table {
  width: 100%;
  min-width: 1120px;
  border-collapse: collapse;
  text-align: left;
  font-size: 0.8rem;
}

.pipeline-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 12px 13px;
  background: #eee3d5;
  color: rgba(39, 29, 25, 0.62);
  font-size: 0.68rem;
  font-weight: 800;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  white-space: nowrap;
}

.pipeline-table td {
  padding: 12px 13px;
  border-top: 1px solid rgba(72, 55, 46, 0.09);
  color: rgba(39, 29, 25, 0.78);
  white-space: nowrap;
}

.pipeline-table tbody tr:hover {
  background: rgba(239, 225, 207, 0.36);
}

.number-cell,
.event-time,
.base-sha {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 0.72rem;
}

.piece-title {
  min-width: 180px;
  font-weight: 700;
  color: var(--text-ink) !important;
}

.thread-cell {
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.status-badge,
.review-verdict {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 4px 9px;
  font-size: 0.68rem;
  font-weight: 800;
  text-transform: capitalize;
}

.status-badge--ready,
.status-badge--merged,
.review-verdict--lgtm {
  background: rgba(116, 227, 156, 0.22);
  color: #17653a;
}

.status-badge--stuck,
.status-badge--error,
.review-verdict--defects {
  background: rgba(255, 140, 124, 0.22);
  color: #9c342c;
}

.status-badge--queued,
.status-badge--sent {
  background: rgba(104, 195, 255, 0.2);
  color: #225f8c;
}

.status-badge--pr_open,
.status-badge--testing,
.status-badge--reviewing,
.status-badge--awaiting_review,
.status-badge--fixing,
.review-verdict--missing {
  background: rgba(255, 197, 108, 0.25);
  color: #80520d;
}

.pipeline-pr-link {
  color: #6f53c9;
  font-weight: 700;
  text-decoration: none;
}

.pipeline-pr-link:hover {
  text-decoration: underline;
}

.pipeline-empty-row {
  padding: 32px !important;
  color: rgba(39, 29, 25, 0.5) !important;
  text-align: center;
}

.pipeline-footer {
  display: flex;
  justify-content: flex-end;
  gap: 18px;
  color: rgba(39, 29, 25, 0.5);
  font-size: 0.72rem;
}

.base-sha {
  cursor: help;
}

@media (max-width: 760px) {
  .pipeline-content {
    padding: 14px;
  }

  .pipeline-topbar {
    align-items: flex-start;
    flex-direction: column;
  }

  .pipeline-run-picker {
    width: 100%;
  }

  .pipeline-run-picker select {
    flex: 1;
    min-width: 0;
  }

  .pipeline-counts {
    gap: 8px;
  }

  .pipeline-count {
    align-items: flex-start;
    flex-direction: column-reverse;
    gap: 6px;
    padding: 10px;
  }

  .pipeline-footer {
    justify-content: flex-start;
    flex-wrap: wrap;
  }
}
</style>
