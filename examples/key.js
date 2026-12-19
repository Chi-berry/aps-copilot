import { saveKey } from '../src/deepseek-key.js'

console.log('保存到 Windows 当前用户的加密文件。再次运行可更新密钥。')
try {
  saveKey()
  console.log('已保存。运行 npm run deepseek 可用示例问题验证。')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
