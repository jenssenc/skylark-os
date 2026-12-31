#!/usr/bin/env node
// workspace 安装时尚未构建 dist，固定命令入口在使用时才载入同包的构建结果。
if (process.argv[2] === 'doctor') require('../dist/doctor.js').runDoctor(process.argv.slice(3));
else { console.error('用法：zelo-core doctor <包目录> [--json]'); process.exitCode = 2; }
