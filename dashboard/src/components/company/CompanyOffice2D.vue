<template>
  <div class="office-wrap">
    <div class="office-bar">
      <span class="office-title">Văn phòng 2D Pixel (Live Canvas · 104 nhân sự)</span>
      <span class="office-legend">
        <i class="dot dot--gold" /> Chủ tịch &amp; Chair
        <i class="dot dot--green" /> Bot có context
        <i class="dot dot--amber" /> Đang chạy
        <i class="dot dot--slate" /> Slot trống / Nghỉ
      </span>
    </div>
    <canvas ref="canvasRef" width="960" height="320" class="office-canvas" aria-label="Bản đồ văn phòng 2D Pixel AgentBridge" />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";

interface BossView {
  role: string;
  name: string;
  isDefaultChair: boolean;
  resting: boolean;
  online: boolean;
}
interface StaffView {
  staffId: string;
  provider: string;
  status: "idle" | "busy";
}

const props = defineProps<{
  bosses: BossView[];
  staff: StaffView[];
  poolSize: number;
  chatgptOnline: boolean;
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);
let rafId = 0;
let tick = 0;

function drawPixelPerson(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  shirt: string,
  skin: string,
  bob: number,
  crown = false,
  resting = false,
) {
  const py = Math.round(y + bob);
  // Shadow
  ctx.fillStyle = "rgba(0,0,0,0.28)";
  ctx.fillRect(x - 6, y + 11, 12, 3);
  // Body
  ctx.fillStyle = shirt;
  ctx.fillRect(x - 5, py + 2, 10, 8);
  // Head
  ctx.fillStyle = skin;
  ctx.fillRect(x - 4, py - 6, 8, 8);
  // Eyes
  ctx.fillStyle = "#0f172a";
  if (resting) {
    ctx.fillRect(x - 3, py - 2, 2, 1);
    ctx.fillRect(x + 1, py - 2, 2, 1);
  } else {
    ctx.fillRect(x - 3, py - 3, 2, 2);
    ctx.fillRect(x + 1, py - 3, 2, 2);
  }
  if (crown) {
    ctx.fillStyle = "#fbbf24";
    ctx.fillRect(x - 4, py - 9, 8, 3);
    ctx.fillRect(x - 4, py - 11, 2, 2);
    ctx.fillRect(x - 1, py - 11, 2, 2);
    ctx.fillRect(x + 2, py - 11, 2, 2);
  }
}

function render() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  tick += 1;
  const w = canvas.width;
  const h = canvas.height;

  // Floor tiles
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(148,163,184,0.08)";
  ctx.lineWidth = 1;
  for (let gx = 0; gx < w; gx += 24) {
    ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke();
  }
  for (let gy = 0; gy < h; gy += 24) {
    ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
  }

  // Executive zone (top)
  ctx.fillStyle = "rgba(245, 158, 11, 0.08)";
  ctx.fillRect(16, 12, w - 32, 92);
  ctx.strokeStyle = "rgba(245, 158, 11, 0.35)";
  ctx.strokeRect(16, 12, w - 32, 92);

  // Owner desk (left-top)
  ctx.fillStyle = "#78350f";
  ctx.fillRect(46, 58, 86, 20);
  drawPixelPerson(ctx, 89, 44, "#1e293b", "#fed7aa", Math.sin(tick * 0.08) * 1.2, true, false);
  ctx.fillStyle = "#fde68a";
  ctx.font = "bold 11px monospace";
  ctx.fillText("OWNER (CHU)", 48, 92);

  // 3 Boss offices
  const bosses = props.bosses.length
    ? props.bosses
    : [
        { role: "claude", name: "Claude", isDefaultChair: false, resting: true, online: false },
        { role: "codex", name: "Codex", isDefaultChair: false, resting: false, online: false },
        { role: "gemini", name: "Gemini", isDefaultChair: true, resting: false, online: true },
      ];
  bosses.forEach((b, i) => {
    const bx = 230 + i * 235;
    ctx.fillStyle = b.isDefaultChair ? "rgba(245,158,11,0.16)" : "rgba(30,41,59,0.75)";
    ctx.fillRect(bx, 22, 205, 72);
    ctx.strokeStyle = b.isDefaultChair ? "#f59e0b" : b.resting ? "#475569" : "#3b82f6";
    ctx.strokeRect(bx, 22, 205, 72);
    // Desk
    ctx.fillStyle = "#334155";
    ctx.fillRect(bx + 18, 60, 56, 16);
    const shirt = b.resting ? "#64748b" : b.role === "gemini" ? "#2563eb" : b.role === "codex" ? "#7c3aed" : "#059669";
    const bob = b.resting ? 0 : Math.sin(tick * 0.1 + i) * 1.4;
    drawPixelPerson(ctx, bx + 46, 46, shirt, "#fde68a", bob, b.isDefaultChair, b.resting);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 12px monospace";
    ctx.fillText(b.name.toUpperCase(), bx + 86, 45);
    ctx.fillStyle = b.isDefaultChair ? "#fbbf24" : b.resting ? "#94a3b8" : "#6ee7b7";
    ctx.font = "11px monospace";
    ctx.fillText(b.isDefaultChair ? "CHAIR" : b.resting ? "RESTING" : b.online ? "ONLINE" : "STANDBY", bx + 86, 63);
  });

  // 100-Bot Staff Floor (20 cols x 5 rows)
  ctx.fillStyle = "rgba(30, 41, 59, 0.45)";
  ctx.fillRect(16, 118, w - 32, 188);
  ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
  ctx.strokeRect(16, 118, w - 32, 188);

  const total = Math.min(props.poolSize || 100, 100);
  for (let i = 0; i < total; i++) {
    const col = i % 20;
    const row = Math.floor(i / 20);
    const dx = 42 + col * 45;
    const dy = 148 + row * 33;
    const slot = props.staff[i];
    // Mini desk
    ctx.fillStyle = slot ? "#1e3a5f" : "#1e293b";
    ctx.fillRect(dx - 12, dy + 4, 24, 9);
    if (slot) {
      const busy = slot.status === "busy";
      const shirt = busy ? "#f59e0b" : slot.provider === "chatgpt" ? "#10b981" : "#38bdf8";
      const bob = busy ? Math.sin(tick * 0.25 + i) * 2 : Math.sin(tick * 0.06 + i) * 0.7;
      drawPixelPerson(ctx, dx, dy - 2, shirt, "#fed7aa", bob, false, false);
    } else {
      ctx.fillStyle = "rgba(148,163,184,0.22)";
      ctx.fillRect(dx - 3, dy - 3, 6, 6);
    }
  }
}

let timer: number | undefined;
onMounted(() => {
  render();
  // Cap at ~15 FPS and pause automatically when browser tab is hidden (low RAM/CPU).
  timer = window.setInterval(() => {
    if (!document.hidden) rafId = requestAnimationFrame(render);
  }, 66);
});

watch(() => [props.bosses, props.staff, props.chatgptOnline], () => { render(); }, { deep: true });

onBeforeUnmount(() => {
  if (timer !== undefined) clearInterval(timer);
  if (rafId) cancelAnimationFrame(rafId);
});
</script>

<style scoped>
.office-wrap { display: flex; flex-direction: column; gap: 8px; }
.office-bar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 0.8rem; }
.office-title { font-weight: 700; color: #e2e8f0; }
.office-legend { display: flex; align-items: center; gap: 10px; opacity: 0.85; font-size: 0.75rem; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 999px; margin-right: 3px; }
.dot--gold { background: #f59e0b; }
.dot--green { background: #10b981; }
.dot--amber { background: #fbbf24; }
.dot--slate { background: #64748b; }
.office-canvas { width: 100%; height: auto; border-radius: 10px; border: 1px solid rgba(148,163,184,0.25); image-rendering: pixelated; }
</style>
