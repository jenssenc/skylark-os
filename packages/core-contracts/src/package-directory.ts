/** 安装和固定包读取共用的普通目录边界；不创建、删除、移动目录或跟随链接。 */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** 先按路径拒绝，不能为判断是否含有连接信息而打开实际配置。 */
export function isPrivatePackagePath(file: string): boolean {
  return file.split("/").some(part => /^(?:\.git|node_modules|\.pgpass|pgpass\.conf|\.?pg_service\.conf)$/iu.test(part)
    || /^\.env(?:\.|$)/iu.test(part) && part !== ".env.example");
}

export function ordinaryPackageDirectory(directory: string): string {
  const absolute = resolve(directory);
  let current = absolute;
  while (true) {
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("部署目录须为不经过链接的普通目录");
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return realpathSync(absolute);
}
