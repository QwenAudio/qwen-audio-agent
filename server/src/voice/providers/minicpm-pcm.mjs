export function decodeBase64(value) {
  return Buffer.from(String(value || ''), 'base64')
}

export function pcm16Base64ToFloat32(value) {
  const input = decodeBase64(value)
  if (input.length % 2 !== 0) {
    throw new Error('MiniCPM-o 输入 PCM16 长度必须是 2 字节的倍数')
  }
  const output = Buffer.allocUnsafe((input.length / 2) * 4)
  for (let source = 0, target = 0; source < input.length; source += 2, target += 4) {
    output.writeFloatLE(input.readInt16LE(source) / 32768, target)
  }
  return output.toString('base64')
}

export function float32Base64ToPcm16(value) {
  const input = decodeBase64(value)
  if (input.length % 4 !== 0) {
    throw new Error('MiniCPM-o 输出 Float32 PCM 长度必须是 4 字节的倍数')
  }
  const output = Buffer.allocUnsafe((input.length / 4) * 2)
  for (let source = 0, target = 0; source < input.length; source += 4, target += 2) {
    const sample = Math.max(-1, Math.min(1, input.readFloatLE(source)))
    const pcm = sample < 0
      ? Math.round(sample * 32768)
      : Math.round(sample * 32767)
    output.writeInt16LE(pcm, target)
  }
  return output.toString('base64')
}
