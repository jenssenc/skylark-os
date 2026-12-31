/** 将声明文件打成新包并输出摘要；不覆盖已有文件，也不递归打包源码工作区。 */
import { closeSync, lstatSync, openSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CoreHostVersionsSchema } from "./compatibility";
import { packCoreDirectory } from "./install";
import { readCoreArchive } from "./archive";
import { verifyCoreDelivery, CoreDeliveryError } from "./doctor";

try {
  const args = process.argv.slice(2);
  if (args.length < 2) throw new Error("缺少包目录或输出路径");
  // 保留原第三个位置参数。没有宿主也没有 --provider 时，按单包检查。
  const rest = args.slice(2), providers: string[] = [];
  const hostFile = rest[0] && !rest[0].startsWith("-") ? rest.shift() : undefined;
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== "--provider" || !rest[i + 1] || rest[i + 1].startsWith("-")) throw new Error("请提供协作目录");
    providers.push(rest[i + 1]);
  }
  const output = resolve(args[1]);
  if (!output.endsWith(".tgz")) throw new Error("Core包使用.tgz扩展名");
  let parent = dirname(output);
  while (true) {
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("输出父路径须为普通目录");
    if (dirname(parent) === parent) break;
    parent = dirname(parent);
  }
  const host = hostFile ? CoreHostVersionsSchema.parse(JSON.parse(readFileSync(hostFile, "utf8"))) : undefined;
  const pack = packCoreDirectory(args[0], host);
  const doctor = verifyCoreDelivery(args[0], readCoreArchive(pack.bytes, pack.sha256).files, host,
    providers.length ? providers : undefined);
  let created = false;
  try {
    // wx 在打开时拒绝旧文件；写失败只删除本次已经创建的新包。
    const fd = openSync(output, "wx"); created = true;
    try { writeFileSync(fd, pack.bytes); } finally { closeSync(fd); }
  } catch (error) {
    if (created) unlinkSync(output);
    throw error;
  }
  process.stdout.write(JSON.stringify({ status: "packed", file: output, coreId: pack.manifest.id, version: pack.manifest.version, sha256: pack.sha256, doctor }) + "\n");
} catch (error) {
  console.error(error instanceof CoreDeliveryError ? error.message : "打包失败，请用 doctor 核对声明、材料与宿主，输出须为普通目录中的新 .tgz 文件。");
  process.exitCode = 1;
}
