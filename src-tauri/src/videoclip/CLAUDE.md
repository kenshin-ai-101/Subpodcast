# src-tauri/src/videoclip/
> L2 | 父级: ../CLAUDE.md

「高光」与时间线选区视频切片管线：支持 YouTube 视频（含本地高清视频缓存直切）与纯音频播客（封面/纯色底 + 截取音频 → 1080×1080 MP4），支持单段与多段蒙太奇转场（淡入淡出 / 黑场 / 左滑）、异步画面体检、片段级高精度重识别与紧包双语字幕导出。
依赖方向单向：mod.rs 编排 → fastclip / inspect / render → ffmpeg；外部经 ytdlp.rs / net.rs / offline.rs / asr.rs。
缓存在 `<data>/work/clips/<video_id|audio-ep>/`：`<起ms>-<止ms>.mp4` + 旁路 `.lead` / `.meta.json` / `.frames.json`；

成员清单
mod.rs: 命令契约与编排；`prepare_segment` 顺序 = 同名缓存 → 本地 `video-cache` 直切 → 覆盖缓存截取 → `fastclip` 快速分片 → `yt-dlp` 兜底；`finish` 非阻塞立即返回，前端异步调 `analyze_prepared`（`video_clip_analyze`）；`prepare_montage` 支持 `xfade`+`acrossfade`（异常自动回退硬拼）；`prepare_audio_ranges` 支持 `acrossfade`
ffmpeg.rs: FFmpeg 边界层；`is_usable` 健康探活缓存跳过损坏二进制、Windows 解压自动同拷同级 `.dll` 并支持最新 BtbN/gyan 镜像、`find`/`ensure`/`hardware_h264`（VideoToolbox 硬编探测与软件回退）；`run` 行级进度与取消杀进程
fastclip.rs: 快速分片取段；64 条进程内 `SIDX_CACHE` + InnerTube ANDROID/IOS 自适应直链对快速解析，1MB × 8 路并发 Range 拉取覆盖分片
inspect.rs: 单通道扫描体检 `analyze_clip`（`ClipAnalysis`：硬字幕检测、5 张候选封面 + 最清晰帧下标、智能主体水平中心 `subject_x`、片段内静音区间 `silences`）
render.rs: 导出引擎；支持紧包 `CueOverlay.x` 水平坐标、精确 `out_fps`、VideoToolbox 硬件加速、无倍速/封面延迟时条件直拷 AAC 音轨、封面 `flash`/`hold`/内嵌 `attached_pic` 与旁路封面图
tests.rs: 离线全链路冒烟（含音频切片、缓存覆盖、体检与倍速导出）；`live_*` 需网络 `--ignored` 手动跑

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
