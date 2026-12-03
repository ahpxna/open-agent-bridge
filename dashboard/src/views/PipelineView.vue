<template>
  <div class="app-shell">
    <AppHeader />
    <main class="pipeline-page">
      <header class="pipeline-heading">
        <div>
          <p class="eyebrow">ORCHESTRATION / READ-ONLY</p>
          <h1>Pipeline runs</h1>
          <p class="lede">Live summaries of pull-request work, tests and review progress.</p>
        </div>
        <div class="toolbar">
          <span class="refresh-status" role="status" aria-live="polite">
            {{ loading ? "Refreshing…" : runs.length + " runs" }}
          </span>
          <button class="btn-ghost" type="button" :disabled="loading" @click="load">Refresh</button>
        </div>
      </header>

      <div v-if="error" class="pipeline-error" role="alert">
        <span>{{ error }}</span>
        <button class="btn-ghost" type="button" :disabled="loading" @click="load">Retry</button>
      </div>

      <section v-if="!loaded" class="empty-state pipeline-empty" role="status">
        <p class="empty-state__title">Loading pipeline runs</p>
        <p class="empty-state__body">Reading the latest saved summaries…</p>
      </section>
      <section v-else-if="runs.length === 0 && error" class="empty-state pipeline-empty" role="status">
        <p class="empty-state__title">Unable to load pipeline runs</p>
        <p class="empty-state__body">The saved summaries could not be read. Retry when the registry is available.</p>
        <button class="btn-ghost" type="button" :disabled="loading" @click="load">Retry</button>
      </section>
      <section v-else-if="runs.length === 0" class="empty-state pipeline-empty" role="status">
        <p class="empty-state__title">No pipeline runs yet</p>
        <p class="empty-state__body">When a coordinator publishes a run summary, it will appear here automatically.</p>
        <button class="btn-ghost" type="button" :disabled="loading" @click="load">Refresh</button>
      </section>

      <section v-else class="run-stack" aria-label="Pipeline run summaries">
        <article v-for="run in runs" :key="run.id" class="run-card">
          <header class="run-card__head">
            <div class="run-card__identity">
              <h2>{{ run.task }}</h2>
              <p class="run-card__meta">
                <span>{{ run.repo }}</span>
                <span>Base {{ run.baseBranch }}</span>
                <span class="mono">{{ run.id }}</span>
              </p>
            </div>
            <span class="state-badge" :class="stateClass(run.state)">{{ stateLabel(run.state) }}</span>
          </header>
          <div class="run-card__dates">
            <span>Created <time :datetime="run.createdAt">{{ formatTime(run.createdAt) }}</time></span>
            <span>Updated <time :datetime="run.updatedAt">{{ formatTime(run.updatedAt) }}</time></span>
          </div>
          <div class="pieces-heading">
            <h3>Pieces</h3>
            <span>{{ run.pieces.length }} tracked</span>
          </div>
          <p v-if="run.pieces.length === 0" class="pieces-empty">No piece summaries have been published.</p>
          <ul v-else class="piece-grid">
            <li v-for="piece in run.pieces" :key="piece.id" class="piece-card">
              <div class="piece-card__head">
                <strong>{{ piece.id }}</strong>
                <span class="state-badge" :class="stateClass(piece.state)">{{ stateLabel(piece.state) }}</span>
              </div>
              <p class="piece-card__branch">{{ piece.branch }} <span>· round {{ piece.round }}</span></p>
              <dl class="checks">
                <div><dt>Tests</dt><dd :class="checkClass(piece.testStatus)">{{ checkLabel(piece.testStatus) }}</dd></div>
                <div><dt>Review</dt><dd :class="checkClass(piece.reviewStatus)">{{ checkLabel(piece.reviewStatus) }}</dd></div>
              </dl>
              <a v-if="piece.prUrl" class="pr-link" :href="piece.prUrl" target="_blank" rel="noopener noreferrer">Open pull request ↗</a>
            </li>
          </ul>
        </article>
      </section>
      <p class="pipeline-footnote">Read-only view. Prompts, shell commands, log paths and raw test output are not displayed.</p>
    </main>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import AppHeader from "@/components/layout/AppHeader.vue";
import { useControlStore } from "@/stores/control";

type PipelineState = "READY" | "STUCK" | "QUEUED" | "WAITING_PR" | "TESTING" | "REVIEWING" | "WAITING_UPDATE";
type CheckStatus = "pending" | "passed" | "failed" | "error";
interface PipelinePiece {
  id: string;
  thread: string;
  branch: string;
  round: number | string;
  state: PipelineState;
  testStatus: CheckStatus;
  reviewStatus: CheckStatus;
  prUrl?: string;
  head?: string;
}
interface PipelineRun {
  id: string;
  task: string;
  repo: string;
  baseBranch: string;
  state: PipelineState;
  createdAt: string;
  updatedAt: string;
  pieces: PipelinePiece[];
}

const control = useControlStore();
const runs = ref<PipelineRun[]>([]);
const loading = ref(false);
const loaded = ref(false);
const error = ref("");
let active = true;
let pollTimer: number | undefined;

const stateLabels: Record<PipelineState, string> = {
  READY: "Ready", STUCK: "Stuck", QUEUED: "Queued", WAITING_PR: "Waiting for PR",
  TESTING: "Testing", REVIEWING: "Reviewing", WAITING_UPDATE: "Waiting for update",
};

function stateLabel(state: PipelineState): string {
  return stateLabels[state] ?? state;
}
function stateClass(state: PipelineState): string {
  return "state--" + state.toLowerCase().replaceAll("_", "-");
}
function checkLabel(status: CheckStatus): string {
  return status[0]!.toUpperCase() + status.slice(1);
}
function checkClass(status: CheckStatus): string {
  return "check--" + status;
}
function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"});
}

async function load() {
  if (loading.value) return;
  loading.value = true;
  try {
    const result = await control.request("/pipeline-runs");
    if (active) {
      runs.value = Array.isArray(result?.runs) ? result.runs as PipelineRun[] : [];
      error.value = "";
    }
  } catch (cause) {
    if (active) error.value = cause instanceof Error ? cause.message : "Unable to load pipeline runs.";
  } finally {
    if (active) {
      loading.value = false;
      loaded.value = true;
    }
  }
}

onMounted(() => {
  void load();
  pollTimer = window.setInterval(() => {
    if (!document.hidden) void load();
  }, 15_000);
});
onBeforeUnmount(() => {
  active = false;
  if (pollTimer !== undefined) window.clearInterval(pollTimer);
});
</script>

<style scoped>
.pipeline-page { position: relative; z-index: 1; width: min(100% - 36px, 1480px); margin: 0 auto; padding: 30px 0 48px; color: var(--text-ink); }
.pipeline-heading, .toolbar, .run-card__head, .run-card__meta, .run-card__dates, .pieces-heading, .piece-card__head {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
}
.pipeline-heading { margin-bottom: 22px; }
.eyebrow { margin: 0 0 7px; color: #806c5d; font: 800 .72rem var(--font-mono); letter-spacing: .12em; }
h1 { margin: 0; color: var(--surface-0); font: 2rem var(--font-display); }
.lede { margin: 7px 0 0; color: rgba(39, 29, 25, .62); }
.toolbar { justify-content: flex-end; }
.refresh-status { color: rgba(39, 29, 25, .58); font-size: .86rem; font-variant-numeric: tabular-nums; }
.btn-ghost { min-height: 38px; padding: 0 14px; border: 1px solid rgba(72, 55, 46, .2); border-radius: 999px; background: rgba(255, 251, 246, .78); color: var(--text-ink); font-weight: 700; }
.btn-ghost:hover:not(:disabled) { background: #fff; border-color: rgba(72, 55, 46, .34); }
.btn-ghost:disabled { opacity: .55; cursor: wait; }
.pipeline-error { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; padding: 12px 16px; border: 1px solid rgba(143, 52, 39, .22); border-radius: 14px; background: rgba(255, 140, 124, .16); color: #80372d; }
.pipeline-empty { min-height: 220px; border: 1px solid rgba(72, 55, 46, .1); border-radius: 22px; background: rgba(255, 251, 246, .58); }
.run-stack { display: flex; flex-direction: column; gap: 16px; }
.run-card { min-width: 0; padding: 20px; border: 1px solid var(--border-mid); border-radius: 22px; background: linear-gradient(180deg, rgba(38, 29, 24, .98), rgba(27, 21, 18, .98)); color: var(--text); box-shadow: var(--shadow-md); }
.run-card__head { align-items: flex-start; }
.run-card__identity { min-width: 0; flex: 1; }
.run-card h2 { margin: 0; color: var(--text); font-size: 1.08rem; overflow-wrap: anywhere; }
.run-card__meta { justify-content: flex-start; margin: 8px 0 0; color: var(--text-dim); font-size: .78rem; }
.mono { font-family: var(--font-mono); overflow-wrap: anywhere; }
.run-card__dates { justify-content: flex-start; margin: 14px 0 18px; color: var(--text-dim); font-size: .76rem; }
.run-card__dates span { display: inline-flex; flex-wrap: wrap; gap: 5px; }
.state-badge { display: inline-flex; align-items: center; min-height: 26px; padding: 3px 9px; border: 1px solid rgba(255, 239, 224, .14); border-radius: 999px; background: rgba(255, 255, 255, .06); color: var(--text-mid); font-size: .7rem; font-weight: 800; white-space: nowrap; }
.state--ready { color: var(--emerald); border-color: rgba(116, 227, 156, .3); }
.state--stuck { color: var(--red); border-color: rgba(255, 140, 124, .35); }
.state--queued, .state--waiting-pr, .state--waiting-update { color: var(--amber); border-color: rgba(255, 197, 108, .3); }
.state--testing, .state--reviewing { color: var(--sky); border-color: rgba(124, 229, 212, .3); }
.pieces-heading { justify-content: flex-start; margin-bottom: 10px; }
.pieces-heading h3 { margin: 0; font-size: .84rem; letter-spacing: .08em; text-transform: uppercase; }
.pieces-heading span, .pieces-empty { color: var(--text-dim); font-size: .78rem; }
.pieces-empty { margin: 0; }
.piece-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 245px), 1fr)); gap: 10px; margin: 0; padding: 0; list-style: none; }
.piece-card { min-width: 0; padding: 13px; border: 1px solid var(--border-dim); border-radius: 14px; background: rgba(255, 255, 255, .045); }
.piece-card__head { align-items: flex-start; }
.piece-card__head strong { min-width: 0; overflow-wrap: anywhere; font-size: .86rem; }
.piece-card__branch { margin: 10px 0; color: var(--text-mid); font: .76rem var(--font-mono); overflow-wrap: anywhere; }
.piece-card__branch span { color: var(--text-ghost); }
.checks { display: flex; gap: 16px; margin: 0; }
.checks div { display: flex; align-items: center; gap: 6px; }
.checks dt { color: var(--text-dim); font-size: .74rem; }
.checks dd { margin: 0; font-size: .74rem; font-weight: 800; }
.check--passed { color: var(--emerald); }
.check--failed, .check--error { color: var(--red); }
.check--pending { color: var(--amber); }
.pr-link { display: inline-block; margin-top: 12px; color: var(--sky); font-size: .78rem; font-weight: 800; text-decoration: none; }
.pr-link:hover { text-decoration: underline; }
.pipeline-footnote { margin: 16px 2px 0; color: rgba(39, 29, 25, .58); font-size: .78rem; }
:focus-visible { outline: 3px solid #6f53c9; outline-offset: 3px; }
@media (max-width: 760px) {
  .pipeline-page { width: min(100% - 24px, 1480px); padding-top: 20px; }
  .pipeline-heading { align-items: flex-start; }
  .toolbar { justify-content: flex-start; }
  .run-card { padding: 15px; }
}
</style>
