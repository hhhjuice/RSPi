export const VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aLonLat;
layout(location = 1) in float aKind;

uniform vec2 uViewport;
uniform float uDpr;
uniform float uScale;
uniform float uYCenter;
uniform float uDriftDeg;
uniform vec2 uSubsolar;

out float vKind;
out float vDay;

const float DEG2RAD = 0.01745329252;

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

void main() {
  // 水平循环漂移：经度在 [-180, 180) 内无缝绕回
  float shiftedLon = mod(aLonLat.x + uDriftDeg + 180.0, 360.0) - 180.0;
  float my = latToMillerY(aLonLat.y);
  vec2 pos = vec2(
    uViewport.x * 0.5 + shiftedLon * DEG2RAD * uScale,
    uViewport.y * 0.5 - (my - uYCenter) * uScale
  );

  // 实时昼夜分界线（基于原始地理坐标的自然明暗）
  float ndotl = dot(toUnitSphere(aLonLat), toUnitSphere(uSubsolar));
  vDay = smoothstep(-0.14, 0.24, ndotl);
  vKind = aKind;

  // 转换到 NDC
  vec2 ndc = (pos / uViewport) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);

  // 像素点大小：陆地更实，海岸略锐，海洋纤细
  float baseSize = aKind > 0.9 ? 2.8 : (aKind > 0.5 ? 2.4 : 1.75);
  gl_PointSize = baseSize * uDpr;
}
`;

export const FRAGMENT_SHADER = `#version 300 es
precision mediump float;

uniform vec3 uLandColor;
uniform vec3 uOceanColor;
uniform float uIsDark;

in float vKind;
in float vDay;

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

  // 自然明暗：昼侧更亮，夜侧柔和保留轮廓
  float dayFactor = mix(uIsDark > 0.5 ? 0.56 : 0.62, 1.0, vDay);
  float baseAlpha = isCoast ? 0.88 : (isLand ? 0.72 : 0.34);
  if (uIsDark < 0.5) {
    baseAlpha = isCoast ? 0.68 : (isLand ? 0.52 : 0.32);
  }

  float alpha = clamp(baseAlpha * dayFactor, 0.0, 0.96) * mask;
  fragColor = vec4(baseColor, alpha);
}
`;
