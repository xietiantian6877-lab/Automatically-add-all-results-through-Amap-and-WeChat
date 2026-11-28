# CCR 地图获客工作台

Windows 桌面工作台，使用 Electron 展示地图商户搜索、电话筛选库和微信操作面板，支持录制操作、条件识别、标签分类及 Excel 关联同步。

当前更新：**1.2.9 · 筛选库标签批量选择**。源码仓库不包含实际商户、电话号码、API Key、录制数据、截图、Excel 文件或本机运行环境。

## 筛选库的新用法

1. 打开“筛选库”，选择一个批次；需要时输入商家、电话或城市关键词。
2. 勾选“已发送”“已添加”“无账号”“无标签”中的一项或多项。多选时，符合任意一项即可；全部取消表示查看全部有电话的记录。
3. 点击“全选筛选结果”，一次勾选所有匹配记录。此操作会替换当前批次之前的勾选，避免筛选外的旧勾选一同执行。
4. 需要直接处理没有标签的记录时，点击“全选无标签”。该操作保留当前批次和关键词，并切换为无标签筛选。
5. “反选”只切换当前筛选结果的勾选状态；“清空勾选”清除当前批次勾选。检查界面显示的已选数量和筛选外数量后，再执行批量任务。

“无标签”表示“微信已发送”“微信已添加”“无账号”三个实际字段均为空；它与标签徽章是否显示无关。一条记录可以同时具有多个标签。筛选及批量选择继续仅包含有有效展示电话的记录。列表超过 1,000 条时只显示前 1,000 条，批量选择和反选仍处理全部匹配记录。

详细变化见 [1.2.9 更新说明](docs/CCR-1.2.9-筛选库更新说明.md)。

## 在已有安装中更新

先退出所有 CCR 窗口并备份原项目，再将此次更新的代码文件复制到原安装目录。保留原来的 `data/`、`runtime/`、`node_modules/`、`导出/`、`截图/` 及关联 Excel 文件。数据和录制保存在 `data/state.json`，识别素材保存在 `data/vision-assets/`。

更新完成后双击 `启动CCR.cmd`。已经打开的程序需要退出后重新启动，才会加载新界面。

## 从源码安装

此仓库提供源码，不是带完整运行环境的安装包。请在 Windows 上准备 Node.js/npm、.NET 8 SDK；地图搜索还需在工作台内填写自己的高德 Web 服务 Key。

在项目根目录运行：

```powershell
npm install
dotnet build .\work\window-host\GlxtWindowHost.csproj -c Release -o .\work\window-host\bin\alignment-fix\net8.0
npm start
```

原生窗口控制程序必须输出到上述目录，因为主进程按该位置查找 `GlxtWindowHost.exe`。使用框架依赖构建时，目标机器需要 .NET 8 Runtime；安装 .NET 8 SDK 的开发机器已包含对应运行时。本机若已有完整的 `runtime/`，程序优先使用其中的 `dotnet.exe` 加载控制组件 DLL。

安装 npm 依赖后，也可以双击 `启动CCR.cmd` 启动。微信窗口嵌入、实际点击和录制功能依赖原生窗口控制组件。

### 智能识别及 Excel 同步环境

图像/文字识别和关联 Excel 的双向同步都使用项目内的 `runtime/vision-python/python.exe`。首次配置可在项目根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\src\setup-vision-runtime.ps1
```

脚本会下载 Python 3.12.10 嵌入环境、安装 `src/vision-requirements.txt` 中的依赖并进行健康检查，需要联网。已有环境需要修复时加 `-Repair`。识别操作说明见 [智能识别使用说明](智能识别使用说明.md)。

本次筛选功能本身不要求重新安装 Python 或重新生成窗口控制组件；已有可用安装可继续使用原运行环境。

## 验证

```powershell
npm run check
npm run test:library
npm run test:macro
```

`check` 检查 JavaScript 语法；`test:library` 验证本次标签筛选和批量选择；`test:macro` 执行原有宏和配套模块回归测试，其中 Excel 用例需要已配置的项目内 Python。`work/` 中的旧端到端脚本可能包含原开发机器路径，不属于通用安装步骤；运行前应检查路径并使用隔离数据。

## 文件与数据

| 位置 | 用途 |
| --- | --- |
| `src/` | Electron 主进程、界面、分类、Excel 和识别服务源码 |
| `work/window-host/` | Windows 窗口控制组件的 C# 源码 |
| `work/test*.cjs`、`work/test*.py` | 回归测试源码 |
| `data/` | 本机筛选库、录制、配置和识别素材，Git 忽略 |
| `runtime/`、`node_modules/` | 本机运行环境和依赖，Git 忽略 |
| `导出/`、`截图/` | 运行时输出，Git 忽略 |

API Key 和操作数据由使用者在本机配置。提交代码时应保留 `.gitignore`，不要将本机数据目录或关联表格加入仓库。
