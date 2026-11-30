/**
 * 眠海背景可调参数：集中存放漂移速度、网格密度、涟漪物理与性能档位，便于微调。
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

  /** 涟漪环形池槽位数（与顶点着色器 uniform 数组长度一致）。 */
  rippleSlots: 16,
  /** 单次涟漪生命周期（秒）。 */
  rippleDurationSec: 2.4,
  /** 涟漪扩散速度（CSS px/秒）。 */
  rippleSpeedPx: 220,
  /** 指针滑动尾迹最小时间间隔（秒）。 */
  rippleTrailMinSec: 0.064,
  /** 指针滑动尾迹最小移动距离（CSS px）。 */
  rippleTrailMinDistPx: 24,
  /** 滑动尾迹涟漪振幅。 */
  rippleTrailAmp: 0.35,
  /** 点击涟漪振幅。 */
  rippleClickAmp: 1.0,
  /** 任务完成中心涟漪振幅。 */
  rippleCompleteAmp: 1.2,

  /** 资产范围微光最大同时显示槽位数。 */
  footprintSlots: 8,
  /** 全球尺度下单个资产最小可视高亮半宽（度），避免局部单景影像不可见。 */
  footprintMinHalfDeg: 1.8,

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
