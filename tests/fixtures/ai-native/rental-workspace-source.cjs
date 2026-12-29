'use strict';
/** 同仓 Rental 的离线用例共享一个源码加载器，保留同一份 ALS、错误类和公共合同。
 * 只读当前包正式出口，不替换依赖独立发行包的历史验证，不创建 Client。 */
const path = require('node:path');
const { createControllerSourceLoader } = require('../../../scripts/controller-sources.cjs');
const loader = createControllerSourceLoader(path.resolve(__dirname, '../../..'));
function loadRental(name) {
  return loader.load(loader.resolveSource(__filename, name, true));
}
// The public Gateway and Rental runtime re-export this factory through getters.
// Replace its definition in the isolated loader so test responses never acquire live transport evidence.
function modelEgressFactorySource() {
  const { createNativeModelEgressTransport } = loadRental('@rental-os/platform-server/ai-gateway');
  const source = loader.declarations.get(createNativeModelEgressTransport);
  if (!source) throw new Error('Shared model egress factory declaration missing');
  return loader.load(source);
}
module.exports = { loadRental, modelEgressFactorySource };
