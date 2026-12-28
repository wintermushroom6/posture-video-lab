// filter.js — 轻量 One Euro 关键点平滑滤波（纯函数/无外部依赖）
// 仅在视频连续递增播放时平滑，手动跳帧/回拖/切换模式时自动重置避免拖影。

export const FILTER_MODES = [
  { id: 'off', zh: '关', en: 'Off' },
  { id: 'light', zh: '轻', en: 'Light' },
  { id: 'strong', zh: '强', en: 'Strong' },
];

const PARAMS = {
  light: { minCutoff: 2.2, beta: 0.08, dCutoff: 1.0 },
  strong: { minCutoff: 0.9, beta: 0.02, dCutoff: 1.0 },
};

function alpha(cutoff, dt) {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
}

class OneEuro1D {
  constructor() { this.reset(); }
  reset() { this.x = null; this.dx = 0; }
  filter(val, dt, { minCutoff, beta, dCutoff }) {
    if (this.x === null || dt <= 0) {
      this.x = val;
      this.dx = 0;
      return val;
    }
    const rawDx = (val - this.x) / dt;
    const ad = alpha(dCutoff, dt);
    this.dx = ad * rawDx + (1 - ad) * this.dx;
    const cutoff = minCutoff + beta * Math.abs(this.dx);
    const a = alpha(cutoff, dt);
    this.x = a * val + (1 - a) * this.x;
    return this.x;
  }
}

/**
 * 姿态关键点平滑器（针对 MediaPipe 33 点归一化坐标）。
 * - 仅在连续递增视频时间（0 < dt <= maxGap）下应用 One Euro 滤波；
 * - 发生回拖、大跨度跳帧或预设变更时自动重置，避免残影/拖影。
 */
export class PoseSmoother {
  constructor(mode = 'light', maxGap = 0.45) {
    this.mode = PARAMS[mode] ? mode : 'off';
    this.maxGap = maxGap;
    this.reset();
  }
  setMode(mode) {
    const next = PARAMS[mode] ? mode : 'off';
    if (next !== this.mode) {
      this.mode = next;
      this.reset();
    }
  }
  reset() {
    this.lastT = null;
    this.fx = [];
    this.fy = [];
  }
  /**
   * @param {Array<{x:number,y:number,z?:number,visibility?:number,presence?:number}>|null} pose
   * @param {number} videoTime 当前视频秒数
   * @param {boolean} [isContinuous=true] 是否处于连续播放/顺序扫描（手动 seek 时传 false）
   */
  apply(pose, videoTime, isContinuous = true) {
    if (!pose || !Array.isArray(pose) || !pose.length) {
      this.reset();
      return pose;
    }
    const cfg = PARAMS[this.mode];
    if (!cfg || !isContinuous || !Number.isFinite(videoTime)) {
      this.reset();
      return pose;
    }
    const dt = this.lastT === null ? 0 : videoTime - this.lastT;
    if (this.lastT === null || dt <= 0 || dt > this.maxGap) {
      this.reset();
      this.lastT = videoTime;
      // 用当前帧初始化滤波器状态，避免首帧跳变
      for (let i = 0; i < pose.length; i++) {
        this.fx[i] = new OneEuro1D();
        this.fy[i] = new OneEuro1D();
        this.fx[i].filter(pose[i].x, 0, cfg);
        this.fy[i].filter(pose[i].y, 0, cfg);
      }
      return pose;
    }
    this.lastT = videoTime;
    const out = new Array(pose.length);
    for (let i = 0; i < pose.length; i++) {
      const q = pose[i];
      if (!this.fx[i]) this.fx[i] = new OneEuro1D();
      if (!this.fy[i]) this.fy[i] = new OneEuro1D();
      out[i] = {
        ...q,
        x: this.fx[i].filter(q.x, dt, cfg),
        y: this.fy[i].filter(q.y, dt, cfg),
      };
    }
    return out;
  }
}
