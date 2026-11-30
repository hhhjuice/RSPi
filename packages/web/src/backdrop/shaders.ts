import { BACKDROP_CONFIG } from "./config";

export const VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aLonLat;
layout(location = 1) in float aKind;
layout(location = 2) in float aSeed;

uniform vec2 uViewport;
uniform float uDpr;
uniform float uScale;
uniform float uYCenter;
uniform float uDriftDeg;
uniform float uTime;
uniform float uBreath;
uniform vec2 uSubsolar;
uniform vec4 uRipples[${BACKDROP_CONFIG.rippleSlots}];
uniform vec4 uFootprints[${BACKDROP_CONFIG.footprintSlots}];
uniform int uFootprintCount;

out float vKind;
out float vDay;
out float vTwilight;
out float vRipple;
out float vAccent;
out float vBreath;

const float PI = 3.14159265359;
const float DEG2RAD = 0.01745329252;
const float RIPPLE_SPEED = ${BACKDROP_CONFIG.rippleSpeedPx.toFixed(1)};
const float RIPPLE_DURATION = ${BACKDROP_CONFIG.rippleDurationSec.toFixed(2)};
const float MIN_HALF_DEG = ${BACKDROP_CONFIG.footprintMinHalfDeg.toFixed(2)};

float latToMillerY(float latDeg) {
  float clamped = clamp(latDeg, -89.9, 89.9);
  return 1.25 * log(tan(0.7853981634 + 0.4 * clamped * DEG2RAD));
}

vec3 toUnitSphere(vec2 lonLatDeg) {
  float lon = lonLatDeg.x * DEG2RAD;
  float lat = lonLatDeg.y * DEG2RAD;
  float cLat = cos(lat);
  return vec3(cLat * cos(lon), cLat * sin(lon), sin(lat));
}

float shortestLonDelta(float a, float b) {
  float d = mod(a - b + 540.0, 360.0) - 180.0;
  return abs(d);
}

float computeFootprintGlow(vec2 lonLat) {
  float glow = 0.0;
  for (int i = 0; i < ${BACKDROP_CONFIG.footprintSlots}; i++) {
    if (i >= uFootprintCount) break;
    vec4 b = uFootprints[i];
    float cLon = 0.5 * (b.x + b.z);
    float cLat = 0.5 * (b.y + b.w);
    float hLon = max(MIN_HALF_DEG, 0.5 * abs(b.z - b.x));
    float hLat = max(MIN_HALF_DEG, 0.5 * abs(b.w - b.y));
    float dx = max(0.0, shortestLonDelta(lonLat.x, cLon) - hLon);
    float dy = max(0.0, abs(lonLat.y - cLat) - hLat);
    float dist = sqrt(dx * dx + dy * dy);
    float g = exp(-dist * dist / 3.2);
    glow = max(glow, g);
  }
  return glow;
}

void main() {
  // 水平循环漂移：经度在 [-180, 180) 内无缝绕回
  float shiftedLon = mod(aLonLat.x + uDriftDeg + 180.0, 360.0) - 180.0;
  float my = latToMillerY(aLonLat.y);
  vec2 pos = vec2(
    uViewport.x * 0.5 + shiftedLon * DEG2RAD * uScale,
    uViewport.y * 0.5 - (my - uYCenter) * uScale
  );

  // 极其克制的微潮汐呼吸，营造沉睡水面的生命感
  float idleSwell = sin(uTime * 0.65 + aLonLat.x * 0.045 + aSeed * 6.28318) * 0.65;
  pos.y += idleSwell * (aKind < 0.1 ? 1.0 : 0.35);

  // 智能体运行呼吸节律
  float breathWave = 0.5 + 0.5 * sin(uTime * 1.85 + aSeed * 6.28318 + aLonLat.x * 0.03);
  vBreath = uBreath * breathWave;
  pos.y += sin(uTime * 1.85 + aLonLat.x * 0.04) * 1.4 * uBreath;

  // 同心圆水面涟漪叠加（径向推波 + 波峰泛光）
  float rippleGlow = 0.0;
  vec2 rippleOffset = vec2(0.0);
  for (int i = 0; i < ${BACKDROP_CONFIG.rippleSlots}; i++) {
    vec4 r = uRipples[i];
    if (r.w <= 0.001) continue;
    float age = uTime - r.z;
    if (age < -0.01 || age > RIPPLE_DURATION) continue;
    age = max(0.0, age);
    vec2 diff = pos - r.xy;
    float d = length(diff);
    float ring = d - age * RIPPLE_SPEED;
    float env = exp(-(ring * ring) / 1150.0) * exp(-age * 1.35) * r.w;
    if (env > 0.002) {
      vec2 dir = diff / max(d, 1.0);
      rippleOffset += dir * sin(ring * 0.115) * 7.5 * env;
      rippleGlow += env * (0.55 + 0.45 * cos(ring * 0.115));
    }
  }
  pos += rippleOffset;
  vRipple = clamp(rippleGlow, 0.0, 1.6);

  // 实时昼夜分界线（基于原始地理坐标）
  float ndotl = dot(toUnitSphere(aLonLat), toUnitSphere(uSubsolar));
  vDay = smoothstep(-0.14, 0.24, ndotl);
  vTwilight = exp(-ndotl * ndotl * 64.0);

  // 当前项目影像资产 bbox 微光（锁死在原始地理坐标上）
  float fp = computeFootprintGlow(aLonLat);
  float fpPulse = 0.72 + 0.28 * sin(uTime * 2.2 + aSeed * 3.14159);
  vAccent = fp * fpPulse;

  vKind = aKind;

  // 转换到 NDC
  vec2 ndc = (pos / uViewport) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);

  // 像素点大小：陆地更实，海岸略锐，海洋纤细，涟漪和信标处微涨
  float baseSize = aKind > 0.9 ? 2.8 : (aKind > 0.5 ? 2.4 : 1.75);
  float sizeBoost = vRipple * 1.5 + vAccent * 1.3 + vBreath * 0.45;
  gl_PointSize = (baseSize + sizeBoost) * uDpr;
}
`;

export const FRAGMENT_SHADER = `#version 300 es
precision mediump float;

uniform vec3 uLandColor;
uniform vec3 uOceanColor;
uniform vec3 uPrimaryColor;
uniform vec3 uRippleColor;
uniform float uIsDark;

in float vKind;
in float vDay;
in float vTwilight;
in float vRipple;
in float vAccent;
in float vBreath;

out vec4 fragColor;

void main() {
  // 像素感圆角微方片，边缘带轻柔抗锯齿
  vec2 q = abs(gl_PointCoord - 0.5);
  float edgeDist = max(q.x, q.y);
  float cornerDist = length(max(q - 0.32, 0.0));
  float mask = 1.0 - smoothstep(0.38, 0.5, edgeDist);
  mask *= 1.0 - smoothstep(0.14, 0.22, cornerDist);
  if (mask <= 0.01) discard;

  bool isLand = vKind > 0.5;
  bool isCoast = vKind > 0.9;

  vec3 baseColor = isLand ? uLandColor : uOceanColor;
  // 晨昏线极淡的冷辉
  baseColor = mix(baseColor, uPrimaryColor, vTwilight * (uIsDark > 0.5 ? 0.2 : 0.14));
  // 涟漪经过时的冰川青 / 银白泛光
  baseColor = mix(baseColor, uRippleColor, clamp(vRipple * 0.72, 0.0, 0.85));
  // 项目资产范围强调色信标
  baseColor = mix(baseColor, uPrimaryColor, clamp(vAccent * 0.92, 0.0, 0.95));

  // 基础明暗：昼侧更亮，夜侧柔和保留轮廓
  float dayFactor = mix(uIsDark > 0.5 ? 0.56 : 0.62, 1.0, vDay);
  float baseAlpha = isCoast ? 0.88 : (isLand ? 0.72 : 0.34);
  if (uIsDark < 0.5) {
    baseAlpha = isCoast ? 0.68 : (isLand ? 0.52 : 0.32);
  }

  float alpha = baseAlpha * dayFactor;
  alpha += vRipple * (isLand ? 0.35 : 0.55);
  alpha += vBreath * (isLand ? 0.14 : 0.18);
  alpha += vAccent * 0.55;
  alpha = clamp(alpha, 0.0, 0.96) * mask;

  fragColor = vec4(baseColor, alpha);
}
`;
