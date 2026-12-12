export const VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aLonMillerY;
layout(location = 1) in vec3 aUnitSphere;
layout(location = 2) in float aKind;
uniform vec2 uViewport;
uniform vec2 uPointer;
uniform vec2 uWave;
out float vLight;
uniform float uDpr;
uniform float uScale;
uniform float uYCenter;
uniform float uDriftDeg;
uniform vec3 uSubsolarVec;
out float vKind;
out float vDay;
const float DEG2RAD = 0.01745329252;
void main() {
  float shiftedLon = mod(aLonMillerY.x + uDriftDeg + 180.0, 360.0) - 180.0;
  vec2 pos = vec2(
    uViewport.x * 0.5 + shiftedLon * DEG2RAD * uScale,
    uViewport.y * 0.5 - (aLonMillerY.y - uYCenter) * uScale
  );
  float radius = distance(pos, uPointer);
  float amplitude = (1.0 - smoothstep(0.0, 176.0, radius)) * uWave.x;
  float wave = sin(radius * 0.056 - uWave.y * 3.0) * amplitude;
  pos.y -= wave * 4.0;
  vLight = amplitude * 0.72 + wave * 0.28;
  vDay = smoothstep(-0.14, 0.24, dot(aUnitSphere, uSubsolarVec));
  vKind = aKind;
  vec2 ndc = (pos / uViewport) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);
  gl_PointSize = (aKind > 0.9 ? 2.8 : (aKind > 0.5 ? 2.4 : 1.75)) * (1.0 + vLight * 0.28) * uDpr;
}
`;

export const FRAGMENT_SHADER = `#version 300 es
precision mediump float;
uniform vec3 uLandColor;
uniform vec3 uOceanColor;
uniform vec3 uGlowColor;
uniform float uIsDark;
in float vKind;
in float vLight;
in float vDay;
out vec4 fragColor;
void main() {
  vec2 q = abs(gl_PointCoord - 0.5);
  float mask = (1.0 - smoothstep(0.38, 0.5, max(q.x, q.y))) * (1.0 - smoothstep(0.14, 0.22, length(max(q - 0.32, 0.0))));
  if (mask <= 0.01) discard;
  bool isLand = vKind > 0.5;
  bool isCoast = vKind > 0.9;
  float dayFactor = mix(uIsDark > 0.5 ? 0.56 : 0.62, 1.0, vDay);
  float baseAlpha = uIsDark < 0.5 ? (isCoast ? 0.68 : (isLand ? 0.52 : 0.32)) : (isCoast ? 0.88 : (isLand ? 0.72 : 0.34));
  vec3 ink = mix(isLand ? uLandColor : uOceanColor, uGlowColor, vLight);
  fragColor = vec4(ink, min(baseAlpha * dayFactor + 0.38 * vLight, 0.96) * mask);
}
`;
