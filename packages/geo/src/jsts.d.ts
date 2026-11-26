declare module "jsts" {
  import type { Geometry } from "geojson";
  interface Shape {
    getArea(): number;
    getLength(): number;
    getCentroid(): Shape;
    distance(other: Shape): number;
    intersects(other: Shape): boolean;
    contains(other: Shape): boolean;
    within(other: Shape): boolean;
    buffer(radius: number): Shape;
    union(): Shape;
  }
  const api: {
    io: {
      GeoJSONReader: new () => { read(g: Geometry): Shape };
      GeoJSONWriter: new () => { write(g: Shape): Geometry };
    };
  };
  export default api;
}
