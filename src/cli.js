#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runScenario } from './simulator.js';
import { renderText } from './report.js';

const args = process.argv.slice(2);
const asText = args.includes('--text');
const strict = args.includes('--strict');
const showHelp = args.includes('--help') || args.includes('-h');
const fileArgument = args.find((argument) => !argument.startsWith('--'));

if (showHelp) {
  process.stdout.write(`用法: affinity-validator [场景 JSON 路径 | -] [--text] [--strict]

  不传路径时读取 examples/incident.json；传 - 时从 stdin 读取。
  --text    输出中文可读报告（默认输出 JSON）
  --strict  检测到前缀亲和事故时以退出码 1 结束

本工具是确定性路由/缓存核算模拟器，不调用真实推理引擎。
`);
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const scenarioPath = fileArgument ?? join(here, '..', 'examples', 'incident.json');

let rawInput;
if (scenarioPath === '-') {
  rawInput = await new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
} else {
  rawInput = await readFile(scenarioPath, 'utf8');
}

const scenario = JSON.parse(rawInput);
const report = runScenario(scenario);

if (asText) {
  process.stdout.write(`${renderText(report)}\n`);
} else {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (strict && report.verdict.incidentDetected) {
  process.exitCode = 1;
}
