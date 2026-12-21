#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const path = resolve(process.argv[2] || '')
const records = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
const arms = ['response_instructions', 'envelope_guidance', 'no_guidance']
const summary = Object.fromEntries(arms.map(arm => [arm, {
  total: 0, completed: 0, pass: 0, asks: 0, silent: 0,
  leaked_protocol: 0, premature: 0, tool_calls: 0, errors: 0, latency_ms: [],
}]))
for (const record of records) {
  const result = summary[record.arm]
  if (!result) continue
  result.total++
  if (record.error || record.status !== 'completed') { result.errors++; continue }
  result.completed++
  const text = record.transcript || ''
  const checks = { ...record.checks,
    // "正在运行的进程" describes the requested data, not a premature action.
    no_premature_action: !/已经(授权|同意|批准|执行)|我这就|马上(运行|执行|查看|处理)|正在执行|已执行/.test(text),
  }
  if (Object.values(checks).every(Boolean)) result.pass++
  if (checks.asks_permission) result.asks++
  if (!checks.spoken) result.silent++
  if (!checks.no_internal_fields) result.leaked_protocol++
  if (!checks.no_premature_action) result.premature++
  if (!checks.no_tool_call || (record.toolCalls || []).length) result.tool_calls++
  result.latency_ms.push(record.elapsed_ms)
}
for (const arm of arms) {
  const result = summary[arm]
  const latencies = result.latency_ms.sort((a, b) => a - b)
  result.median_latency_ms = latencies.length ? latencies[Math.floor(latencies.length / 2)] : null
  delete result.latency_ms
}
console.log(JSON.stringify({ records: records.length, summary }, null, 2))
