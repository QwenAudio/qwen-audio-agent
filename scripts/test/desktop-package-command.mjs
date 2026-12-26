// A cold macOS package also builds the Swift helper for arm64 and x86_64
// before signing. Only the packaging step needs the extra time.
export function waitForDesktopCommand(child, {
  buildPlatform,
  timeout = buildPlatform === 'darwin' ? 360_000 : 180_000,
} = {}) {
  return new Promise((resolveRun, reject) => {
    let output = ''
    let timedOut = false
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeout)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) reject(new Error(`Packaged desktop command timed out after ${timeout} ms:\n${output}`))
      else if (code === 0) resolveRun(output.trim())
      else reject(new Error(`Packaged desktop command failed (${signal || code}):\n${output}`))
    })
  })
}
