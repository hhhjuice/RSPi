# 来源和修改说明

- 上游 [DORA](https://github.com/Junjue-Wang/DORA)，Junjue Wang 等，*DORA: Can LLM Agents Respond to Disasters?*，[论文](https://arxiv.org/abs/2605.11633)。本目录包含基于上游提交 `0463254facde24302fa4fef360975f6d1f195eee` 的六个工具模块和感知网络实现。保留 [Apache License 2.0](LICENSE) 和原文件署名。
- 建筑组的 HTTP 网关与复核工具基于 [DORA 交接版本](https://github.com/MjcLeo/DORA/tree/b11a1dd6e728e8aa559d644207a7b3161139eb98)。王毅博负责 HTTP 服务与建筑复核和救援方案，孟俊臣负责本次 RSPi 接入整理、逐栋证据接口、模型缓存共享及文件路径适配。SAMPolyBuild 后端单独安装，见 [作者仓库](https://github.com/wchh-2000/SAMPolyBuild)。
- 本次修改涉及服务端输入输出目录、权限标注、嵌套工具调用范围、HTTP 文件传输、共享模型缓存、权重校验和逐栋复核流程。代码仅保留运行服务所需的模块及测试。场景插件、题库、模型权重和个人配置不随服务发布。
- Built with DINOv3. DINOv3 源码依照 [DINOv3 License](src/dora/tools/segmentation/dinov3/LICENSE) 提供。SegFormer 源码的许可见 [NVIDIA Source Code License](src/dora/tools/segmentation/segformer/LICENSE)。模型权重和输入数据各自遵循其来源条款。
