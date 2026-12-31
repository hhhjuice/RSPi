# 工具索引

名称为服务端工具名。RSPi 中按连接器命名空间检索。下表标记只读操作以及写文件、推理或调用外部服务等需要审批的操作。完整参数类型和可选参数见各端点的 `tools/list`。

## dora-analysis（41）

| 工具 | 权限标注 | 必填参数 |
| --- | --- | --- |
| `tool.loop` | 需审批 | `calls`、`loop_over` |
| `tool.reduce` | 只读 | `values`、`field` |
| `ras.count_pixels` | 只读 | `mask_path`、`classes` |
| `ras.sample_point` | 只读 | `image_path`、`row`、`col` |
| `ras.sample_points` | 只读 | `image_path`、`points` |
| `ras.stats` | 只读 | `image_path` |
| `ras.threshold` | 需审批 | `image_path`、`threshold` |
| `ras.diff` | 需审批 | `image_a_path`、`image_b_path` |
| `mask.compose_multiclass` | 需审批 | `mask_paths`、`class_values` |
| `ras.vectorize` | 需审批 | `mask_path`、`classes` |
| `ras.clip` | 需审批 | `image_path`、`x1`、`x2`、`y1`、`y2` |
| `ras.concat` | 需审批 | `image_path_list` |
| `vec.connected_components` | 只读 | `vector_path` |
| `vec.intersect` | 需审批 | `vector_a_path`、`vector_b_path` |
| `vec.max_polygon` | 只读 | `vector_path` |
| `vec.centroid` | 只读 | `vector_path` |
| `vec.pixel_to_world` | 只读 | `raster_path`、`pixel_row`、`pixel_col` |
| `vec.buffer` | 需审批 | `vector_path`、`meter` |
| `vec.kbuffer` | 需审批 | `vector_path`、`meters` |
| `vec.road_centerline_extraction` | 需审批 | `mask_path` |
| `vec.build_graph` | 需审批 | `centerline_path` |
| `vec.graph_shortest_path` | 只读 | `graph_path`、`start`、`end` |
| `vec.length` | 需审批 | `vector_path` |
| `vec.perimeter` | 需审批 | `vector_path` |
| `vec.raster_stats` | 需审批 | `vector_path`、`raster_path` |
| `vec.filter_by_area` | 需审批 | `vector_path`、`min_area_m2`、`pixel_size_m` |
| `vec.filter_by_attribute` | 需审批 | `vector_path`、`attribute_name`、`allowed_values` |
| `vec.filter_by_distance` | 需审批 | `vector_path`、`center_lat`、`center_lon`、`max_distance_m` |
| `vec.nearest` | 需审批 | `vector_a_path`、`vector_b_path` |
| `vec.clip` | 需审批 | `vector_path`、`roi_vector_path` |
| `ras.hillshade` | 需审批 | `dem_path` |
| `ras.slope` | 需审批 | `dem_path` |
| `ras.reproject` | 需审批 | `raster_path`、`dst_crs` |
| `ras.resample` | 需审批 | `raster_path`、`target_pixel_size_m` |
| `ras.focal_stats` | 需审批 | `raster_path` |
| `vec.convex_hull` | 需审批 | `vector_path` |
| `vec.voronoi` | 需审批 | `points_path` |
| `vec.dissolve` | 需审批 | `vector_path` |
| `vec.simplify` | 需审批 | `vector_path`、`tolerance` |
| `vec.point_in_polygon` | 只读 | `points_path`、`polygons_path` |
| `vec.repair_min_edges` | 需审批 | `graph_path` |

## dora-calculate（15）

| 工具 | 权限标注 | 必填参数 |
| --- | --- | --- |
| `ras.area` | 只读 | `mask_path`、`pixel_size_m` |
| `ras.grid_windows` | 只读 | `image_path`、`n` |
| `calc.volume` | 只读 | `area_m2`、`depth_m` |
| `calc.add` | 只读 | `a`、`b` |
| `calc.mul` | 只读 | `a`、`b` |
| `calc.point_distance` | 只读 | `point_a`、`point_b` |
| `calc.sub` | 只读 | `a`、`b` |
| `calc.diff` | 只读 | `a`、`b` |
| `calc.div` | 只读 | `a`、`b` |
| `calc.greater_than` | 只读 | `a`、`b` |
| `tool.chart_data` | 只读 | `values`、`value_field` |
| `logi.truck_trips` | 只读 | `volume_m3`、`capacity_m3` |
| `calc.weighted_sum` | 只读 | `values`、`weights` |
| `logi.priority_score` | 只读 | `items`、`criteria` |
| `logi.resource_allocation` | 只读 | `demands`、`total_supply` |

## dora-perception（31）

| 工具 | 权限标注 | 必填参数 |
| --- | --- | --- |
| `seg.building_damage` | 需审批 | `pre_image_path`、`post_image_path` |
| `seg.building_damage_opt_sar` | 需审批 | `pre_image_path`、`post_image_path` |
| `seg.lava` | 需审批 | `pre_image_path`、`post_image_path` |
| `seg.reconstruction_building` | 需审批 | `pre_image_path`、`post_image_path` |
| `seg.landslide_ms` | 需审批 | `post_image_path` |
| `seg.landslide_bitemporal` | 需审批 | `pre_image_path`、`post_image_path` |
| `seg.reservoir` | 需审批 | `post_image_path` |
| `seg.road_damage` | 需审批 | `pre_image_path`、`post_image_path` |
| `seg.vehicle` | 需审批 | `post_image_path` |
| `seg.playground` | 需审批 | `post_image_path` |
| `seg.swimming_pool` | 需审批 | `post_image_path` |
| `seg.storage_tank` | 需审批 | `post_image_path` |
| `seg.bridge` | 需审批 | `post_image_path` |
| `seg.harbor` | 需审批 | `post_image_path` |
| `seg.roundabout` | 需审批 | `post_image_path` |
| `seg.ship` | 需审批 | `post_image_path` |
| `seg.plane` | 需审批 | `post_image_path` |
| `seg.flood` | 需审批 | `pre_image_path`、`post_image_path` |
| `seg.vegetation` | 需审批 | `image_path` |
| `seg.building_lowres` | 需审批 | `image_path` |
| `seg.building_intact_aerial` | 需审批 | `post_image_path` |
| `seg.building_damage_aerial` | 需审批 | `post_image_path` |
| `seg.building_destroyed_aerial` | 需审批 | `post_image_path` |
| `seg.pool_aerial` | 需审批 | `post_image_path` |
| `seg.road_intact_aerial` | 需审批 | `post_image_path` |
| `seg.road_debris_aerial` | 需审批 | `post_image_path` |
| `seg.tree_fallen_aerial` | 需审批 | `post_image_path` |
| `seg.tree_standing_aerial` | 需审批 | `post_image_path` |
| `seg.vehicle_free_aerial` | 需审批 | `post_image_path` |
| `seg.vehicle_trapped_aerial` | 需审批 | `post_image_path` |
| `seg.water_aerial` | 需审批 | `post_image_path` |

## dora-vis（11）

| 工具 | 权限标注 | 必填参数 |
| --- | --- | --- |
| `vis.overlay_mask` | 需审批 | `image_path`、`mask_path` |
| `vis.add_map_elements` | 需审批 | `image_path` |
| `vis.damage_map` | 需审批 | `base_image_path`、`overlay_mask_path` |
| `vis.pie_chart` | 需审批 | `data` |
| `vis.route_map` | 需审批 | `base_image_path`、`path_pixels` |
| `vis.bar_chart` | 需审批 | `data` |
| `vis.line_chart` | 需审批 | `data` |
| `vis.before_after_panel` | 需审批 | `pre_image_path`、`post_image_path` |
| `vis.temporal_panel` | 需审批 | `image_paths` |
| `vis.report_page` | 需审批 | `map_image_path`、`chart_image_path` |
| `vis.heatmap` | 需审批 | `points_path` |

## dora-model（2）

| 工具 | 权限标注 | 必填参数 |
| --- | --- | --- |
| `report.extract_evidence` | 只读 | `trajectory` |
| `model.summarize` | 需审批 | `task_question`、`trajectory` |

## dora-poi（8）

| 工具 | 权限标注 | 必填参数 |
| --- | --- | --- |
| `poi.search_by_name` | 需审批 | `geojson_path`、`name` |
| `poi.to_vector` | 需审批 | `geojson_path` |
| `poi.group_by` | 只读 | `data`、`group_field` |
| `poi.world_to_pixel` | 需审批 | `geojson_path`、`raster_path` |
| `poi.filter_by_damage` | 只读 | `data` |
| `poi.filter_by_intact` | 只读 | `data` |
| `poi.filter_by_attribute` | 只读 | `data`、`attribute_name`、`allowed_values` |
| `poi.damage_population_exposure` | 只读 | `damage_feature_stats`、`population_feature_stats` |

## dora-review（7）

| 工具 | 权限标注 | 必填参数 |
| --- | --- | --- |
| `review.probe_global_shift` | 只读 | `pre_image_path`、`post_image_path` |
| `review.probe_cloud_occlusion` | 只读 | `pre_image_path`、`post_image_path` |
| `review.check_box_alignment` | 只读 | `pre_image_path`、`post_image_path` |
| `review.extract_footprints` | 需审批 | `image_path` |
| `review.vlm_inspect_quad` | 需审批 | `pre_image_path`、`post_image_path`、`geometry_geojson` |
| `review.rescue_priority` | 需审批 | `footprints_geojson_path`、`road_mask_path`、`building_grades` |
| `review.evidence` | 需审批 | `op`、`params` |
