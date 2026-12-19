import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

// 仅在显式开启 DeepSeek 时读取。不查找 .env 文件，不在命令行传递密钥。
export const keyPath = process.platform === 'win32' && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, 'APS-Copilot', 'deepseek.dpapi') : undefined

export function hasSavedKey() {
  return Boolean(keyPath && existsSync(keyPath))
}

function powershell(script, options) {
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-Command',
    "$ErrorActionPreference='Stop';$env:PSModulePath=$PSHOME+'\\Modules';" + script], {
    env: { ...process.env, APS_CREDENTIAL_PATH: keyPath }, encoding: 'utf8',
    windowsHide: true, ...options,
  })
  if (result.status !== 0) throw new Error('Windows 凭据操作失败，请在当前用户的终端重新运行 npm run key。')
  return result.stdout?.trim()
}

export function saveKey() {
  if (!keyPath || !process.stdin.isTTY) throw new Error('请在 Windows 终端运行，其他平台可使用 DEEPSEEK_API_KEY。')
  powershell(String.raw`
    $file = $env:APS_CREDENTIAL_PATH
    $secret = Read-Host 'DeepSeek API key (hidden)' -AsSecureString
    if ($secret.Length -lt 16 -or $secret.Length -gt 256) { exit 2 }
    $cipher = ConvertFrom-SecureString -SecureString $secret
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
    [IO.File]::WriteAllText($file, $cipher, [Text.Encoding]::ASCII)
  `, { stdio: ['inherit', 'inherit', 'ignore'] })
}

export function deepseekModel(env = process.env, allowSaved = false) {
  let key = env.DEEPSEEK_API_KEY?.trim()
  if (!key && allowSaved && hasSavedKey()) {
    key = powershell(String.raw`
      $secret = ConvertTo-SecureString ([IO.File]::ReadAllText($env:APS_CREDENTIAL_PATH))
      [Console]::Out.Write([Net.NetworkCredential]::new('', $secret).Password)
    `, { stdio: ['ignore', 'pipe', 'ignore'] })
  }
  if (!key || !/^[!-~]{16,256}$/.test(key)) {
    throw new Error('缺少有效的 DeepSeek 密钥，请运行 npm run key 或配置 DEEPSEEK_API_KEY。')
  }
  return { provider: 'deepseek', name: 'deepseek-flash', key }
}
