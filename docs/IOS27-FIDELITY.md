# Drive 液态玻璃：iOS 27 对照验收

**2026-12-12｜目标：以 iOS 27 原生为准，在 Web 上尽可能等效。** 不是把 iOS 26 改名为 27，也不是已经证明像素、触感或动画逐帧一致。Apple 没有在以下资料公开渲染器参数；本项目的 CSS 数值是工程调校，不是 Apple 的设计规格。

## 参考基线

- Apple 已发布 [iOS 27](https://www.apple.com/newsroom/2026/09/major-updates-for-apples-software-platforms-are-now-available/) 和 [iOS / iPadOS 27 SDK 发行说明](https://developer.apple.com/documentation/ios-ipados-release-notes/ios-ipados-27-release-notes)。验收时记录实际 iOS 构建号，例如 [27.0 (24A437)](https://developer.apple.com/news/releases/?id=06302025e)，不要把不同小版本的截图混在同一基线。
- [Apple 27 设计套件](https://developer.apple.com/design/resources/) 的 [6 月公布](https://developer.apple.com/news?id=e2lxw9l1) 和 [9 月更新](https://developer.apple.com/design/whats-new/) 明确包含新玻璃和组件。后者也记录了 6 月针对 27 更新的滚动边缘、标签栏和搜索 HIG。Kit 仅用于对照；仓库不包含 Apple 的素材、字体文件或组件。
- [Apple iOS 27 Mail 玻璃示意](https://www.apple.com/v/os/g/images/shared/improvements/design__b82s0uhegkmu_large.jpg) 是官方 27 材质视觉参考，不是 Drive 页面像素基线。具体组件形态再按 27 Kit 或同系统原生控件实测。

| 项目 | Apple 基线 | 本地 Web 已证明 | 原生/真机补验 |
| --- | --- | --- | --- |
| 材质与折射 | [WWDC26 平台更新](https://developer.apple.com/videos/play/wwdc2026/102/)、[27 产品页](https://www.apple.com/sg/os/ios/#os-improvements)：均匀扩散、高光与暗轮廓、从清透到着色；[HIG Materials](https://developer.apple.com/design/human-interface-guidelines/materials)：玻璃给功能层，普通文件内容用实底。 | 常规导航玻璃降低色散并提高扩散。Chrome 实际 SVG filter 的模糊值随 0 / 60% / 100% 设置为 6 / 13.2 / 18 CSS px；底栏基底着色透明度 0.39 / 0.745 / 0.98；旧预设独立。 | 同一平滑底图和高频底图下，比较各透明度的高光、暗边、文字可读性和移动时的折射；单独验证 iOS Safari 的 CSS 回退，不能把 Chrome SVG 效果当作 WebKit 或原生着色器。 |
| 标签、工具栏、适配 | [HIG Tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars)、[Layout](https://developer.apple.com/design/human-interface-guidelines/layout)、[WWDC26 Modernize UIKit](https://developer.apple.com/videos/play/wwdc2026/278/)：可见标签，宽且矮的常规布局可并排放图标、文案；按可用空间适配。 | 320–720 宽竖向测试和 844×390 矮宽模拟；后者含左右各 50 px 模拟安全区、44 px 命中高度及对齐的选中胶囊。桌面保留侧栏，窄屏独立搜索入口不吞掉四个主标签。 | iPhone 竖屏/横屏与 Safari 地址栏展收；如果验收覆盖 iPhone Duo 或 iPad，另测安全区、折叠姿态和窗口尺寸。CSS px 不等同直接照抄 Apple Kit 的 pt。 |
| 控件层级与搜索 | [HIG Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars)、[WWDC26 Search](https://developer.apple.com/videos/play/wwdc2026/292/)、[HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility)：操作分组、减少无意义着色、常用触控目标推荐 44×44 pt。 | 上传是主要着色动作，设置/下载/刷新/排序为弱化命令；长排序项在 320–402 px 不折成两层；真正触屏模拟可打开搜索和分享编辑。 | 在中英文和更大的 iOS 文本尺寸下查标签、标题、搜索键盘及触控目标；用 VoiceOver 确认阅读和动作顺序，不以 Chrome 的键盘测试替代。 |
| 滚动与弹簧 | [27 更新后的 HIG Scroll views](https://developer.apple.com/design/human-interface-guidelines/scroll-views)、[WWDC26 UIKit](https://developer.apple.com/videos/play/wwdc2026/278/)、[HIG Motion](https://developer.apple.com/design/human-interface-guidelines/motion)：优先 automatic 滚动边缘，分隔成组控件/文字；原生可交互收放。 | 滚动工具栏有连续底带，尾端柔化而不是文件名穿透。在相同 402 px 深色夹具的工具栏间隙（x=150–177, y=114–164），亮度 p95 从 180 降至 4（sRGB 8 位观察值，不是 WCAG 对比）；触摸横滑、取消与单次切换通过。 | 同一手势做帧录制，比较胶囊变形、菜单跟手、快速掉头、滚动阻尼与高刷新率帧表现。Web 缩合保留四个标签可见，不等同 UIKit 的完整折叠，也没有原生触觉反馈。 |
| 明暗与辅助功能 | [Apple 系统辅助功能测试](https://developer.apple.com/documentation/accessibility/testing-system-accessibility-features-in-your-app)、[HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility)：减少透明度保可读，减弱动态效果，增加对比度时不只靠色彩。 | Chrome 亮/暗、强制颜色、减少透明度和减弱动效模拟；不透明工具栏不再采样背景，底栏没有缩放或位移；分享正文/徽标抽样对比亮色最低 4.61:1、暗色 7.16:1。 | 在 iOS 设置中分别与组合开启「降低透明度」「增强对比度」「减弱动态效果」和更大文字，检查 Safari 实际暴露的设置及回退；验证键盘、VoiceOver 和真实颜色。浏览器不能读取原生 Liquid Glass 滑条，Drive 外观滑条是自己的设置。 |

## 本地复验和真机签收

1. 从 Drive 仓库运行 `npm run test:web`、`node scripts/motion-lint.mjs apps/web/styles`、`node scripts/run-checks.mjs --only browser-check,share-check,feel-check`。后者默认启动一次性本机服务，不需要正在运行的 Drive、真实账户或生产数据。 本轮三组通过：主入口 15/15、分享 67/67、动效 55/55。
2. 在同样的示例文件夹中，竖屏模拟 390×844 与 402×874；另设 320 px 和 844×390，提供手机安全区。分别检查亮/暗、透明度 0 / 60 / 100%，上下滚动、横滑底栏后松手和取消、打开排序及分享编辑。Chrome 158 此轮 38 项专门对照检查及 75 项定向 Node 检查全部通过。
3. 用有 iOS 27 的实体 iPhone 在 Safari 加载**隔离副本**；并在同一构建号、相同设备、缩放、DPR、文字尺寸与外观设定下，用 Apple 27 Kit 或用系统组件做的原生对照页采集相同布局的截图、触摸和滚动录像。控制底图及文本后才能做像素差异比较；不把不同内容的截图当作差异数值。分别记录 3 项：控件能否读/点、视觉差异在哪里、过渡和手势是否一致。未完成这一栏前，不宣称 100% 原生还原。

本地示例证据（`.tmp` 为临时输出，可能会清理，未提交原生图片）：

- `.tmp/chrome-shell-Atvz0j/automatic-edge-light.png`、`automatic-edge-dark.png`、`compact-844x390.png`、`mobile-light.png`：本轮终态。
- `.tmp/chrome-shell-tmt26Y/scroll-dark.png` 与 `.tmp/chrome-shell-Atvz0j/scroll-dark.png`：相同尺寸、夹具和滚动距离的滚动工具栏前后对照。
- `.tmp/chrome-shell-IkduTK/owner-320.png`、`labels-dark.png`：分享管理，包含长名称及四个 44 px 动作。

实现位置：`apps/web/styles/{base,liquid-glass,navigation,tokens}.css`、`apps/web/ui/chrome.js`。相关回归见 [UI Motion](UI-MOTION.md) 和 `apps/web/test/mobile-chrome.test.js`。
