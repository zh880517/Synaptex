# Node 运行环境

## 支持的 Node 版本

`@synaptex/cli` 只支持 `package.json#engines` 声明的 Node `>=24.9.0 <25` 或 `>=26.0.0 <27`。安装前使用现有 `node --version` 检查范围，包安装不会替用户获取或切换 Node。

## 服务数据目录

服务数据目录按 `SYNAPTEX_HOME`、Windows `%APPDATA%\Synaptex`、其他系统 `~/.synaptex` 的顺序解析。配置、索引、工作区登记、授权、日志、锁文件和运行时 profile 位于该目录，包文件和 `synaptex` 用户命令位于 npm 前缀。

## 用户命令和部署入口

npm 包通过根目录 `npm-shim.js` 提供 `synaptex` 用户入口，服务命令是 `synaptex serve`。Windows 用户前缀、自启动和更新步骤统一见[用户目录部署](deployment.md)。

## 旧数据迁移边界

迁移只转换经过新包校验的 `config.json`、可读 `index.db`、工作区登记和授权。旧备份、日志、锁文件、运行时 profile、发布缓存和密钥密文不迁移，无法校验的索引由新服务重建。
