/**
 * 粒子世界地图背景可调参数：集中存放漂移速度、网格密度与性能档位。
 */
export const BACKDROP_CONFIG = {
  /** 地图向东循环漂移角速度（度/秒），约 24 分钟绕地球一周。 */
  driftDegPerSec: 0.25,
  /** 屏幕点阵像素步长（CSS px）。 */
  gridStepPx: 6,
  /** 海洋区域粒子保留比例（与陆地形成疏密对比）。 */
  oceanKeepRatio: 0.34,
  /** 背景画布最大渲染 DPR，控制高分屏 GPU 填充率。 */
  maxDpr: 1.5,

  /** 纵向视口参考裁切范围（度），略偏北半球。 */
  latMinDeg: -75,
  latMaxDeg: 80,

  /** 欢迎态 / 三栏工作态背景重绘帧率上限。 */
  welcomeFpsCap: 60,
  workspaceFpsCap: 30,

  /** 自动性能降级阈值：连续 2 个 3 秒窗口 rAF 均低于 40fps 时降级为静态。 */
  degradeFpsThreshold: 40,
  degradeWindowMs: 3000,
  degradeWindowsRequired: 2,

  /** 太阳直射点刷新周期（毫秒）。 */
  solarRefreshMs: 60_000,
  /** 窗口缩放重建点阵防抖时长（毫秒）。 */
  resizeDebounceMs: 200,
} as const;
