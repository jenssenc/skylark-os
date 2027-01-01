/** 归档与浏览器发行引用共用的资源上限；不加载压缩、文件或安装实现。 */
import { CORE_PACKAGE_FILE_LIMIT } from "./manifest";

export const CORE_ARCHIVE_LIMITS = Object.freeze({ files: CORE_PACKAGE_FILE_LIMIT, fileBytes: 32 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 });
