import { Worker } from 'node:worker_threads'
import { rerank, RERANK_VERSION } from '../shared/rerank'
import { baseRanking, type SharedDetector } from '../shared/shared-detector'
import { fitRanker, type TrainingRow } from './train'
import { baseCondition, ENVIRONMENTS, environmentName, packReferences, type ReferenceGroup } from './reference'
import { fitTemperature, mean, softmax } from './math'

const topIndex = (values: number[]) => values.indexOf(Math.max(...values))

function binaryMetrics(probabilities: number[][], truth: number[]) {
  const correct = probabilities.map((row, i) => Number(topIndex(row) === truth[i]))
  const confidence = probabilities.map(row => Math.max(...row))
  const accuracy = mean(correct), positives = correct.reduce((sum, value) => sum + value, 0)
  const ordered = confidence.map((value, i) => ({ value, correct: correct[i] })).sort((a, b) => a.value - b.value)
  let wins = 0, negatives = 0
  for (let i = 0; i < ordered.length;) {
    let end = i + 1
    while (end < ordered.length && ordered[end].value === ordered[i].value) end++
    let positive = 0
    for (let j = i; j < end; j++) positive += ordered[j].correct
    const negative = end - i - positive
    wins += positive * (negatives + .5 * negative)
    negatives += negative
    i = end
  }
  let ece = 0
  for (let bin = 0; bin < 10; bin++) {
    const indices = confidence.flatMap((value, i) => Math.min(9, Math.floor(value * 10)) === bin ? [i] : [])
    if (indices.length) ece += indices.length / truth.length
      * Math.abs(mean(indices.map(i => confidence[i])) - mean(indices.map(i => correct[i])))
  }
  return { groups: truth.length, top1_correct: positives, accuracy,
    binary_nll: -mean(confidence.map((value, i) => Math.log(Math.max(correct[i] ? value : 1 - value, 1e-15)))),
    binary_brier: mean(confidence.map((value, i) => (value - correct[i]) ** 2)),
    auc: positives && negatives ? wins / (positives * negatives) : null, ece,
    constant_binary_nll: -mean(correct.map(value => Math.log(Math.max(value ? accuracy : 1 - accuracy, 1e-15)))),
    constant_binary_brier: accuracy * (1 - accuracy),
    multiclass_nll: -mean(probabilities.map((row, i) => Math.log(Math.max(row[truth[i]], 1e-15)))) }
}

export function scoreFold(ids: string[], rows: TrainingRow[], panel: ReferenceGroup[], excluded: number[]) {
  const conditions = new Set(excluded.map(environmentName))
  const training = rows.filter(row => !conditions.has(baseCondition(row.condition_id)))
  const held = panel.flatMap((group, i) => excluded.includes(group.environment) ? [i] : [])
  const heldIds = new Set(held.flatMap(i => panel[i].row_ids))
  if (training.some(row => heldIds.has(row.row_id)) || new Set(training.map(row => row.source)).size !== ids.length) {
    throw new Error('Held-out rows leaked into training or a model lost all training rows.')
  }
  const ranker = fitRanker(training, ids)
  const refs = packReferences(ids, training, panel.filter(g => !excluded.includes(g.environment)))
  const byId = new Map(rows.map(row => [row.row_id, row.numbers]))
  const predictions = held.map(index => {
    const answers = panel[index].row_ids.map(key => byId.get(key)!)
    const base = baseRanking(answers, ranker)
    const ranking = rerank(base, answers, refs, RERANK_VERSION)
    const legacy = excluded.length === 1 ? rerank(base, answers, refs, 1) : undefined
    if (ranking.length !== ids.length || !ranking.every(Number.isFinite)) throw new Error('Invalid fold predictions.')
    return { index, base, ranking, legacy }
  })
  return { excluded, predictions, trainingRows: training.length }
}
type FoldResult = ReturnType<typeof scoreFold>

/**
 * Fit one positive temperature on the frozen ranker; ranking unchanged. Each environment is refit
 * without its own groups, and the nested check also excludes the outer environment from every inner fit.
 */
export async function calibrate(run: string, rows: TrainingRow[], panel: ReferenceGroup[], artifact: SharedDetector,
  progress: (message: string) => void, reference: Uint8Array) {
  const ids = artifact.model_ids
  const truth = panel.map(group => ids.indexOf(group.model))
  const pairScores = new Map<string, Map<number, number[]>>()
  const scores: number[][] = Array(panel.length), first: number[][] = Array(panel.length)
  const previous: number[][] = Array(panel.length)
  const folds = ENVIRONMENTS.flatMap(e => [[e], ...ENVIRONMENTS.slice(e).map(inner => [e, inner])])
  let fits = 0
  function record({ excluded, predictions, trainingRows }: FoldResult) {
    const name = excluded.map(value => String(value).padStart(2, '0')).join('-')
    progress(`FOLD ${name}: ${trainingRows} training rows (${++fits}/${folds.length})`)
    if (excluded.length === 1) {
      for (const { index, ranking, base, legacy } of predictions) {
        if (!legacy) throw new Error('Missing legacy shortlist scores.')
        previous[index] = legacy
        scores[index] = ranking
        first[index] = base
      }
    } else {
      pairScores.set(excluded.join('-'), new Map(predictions.map(p => [p.index, p.ranking])))
    }
  }

  // Large reference libraries can opt in to parallel fits. Each worker prepares its
  // own feature cache from the same snapshot and receives disjoint environment folds.
  const count = Math.min(12, Math.max(1, Math.floor(Number(process.env.FPD_RETRAIN_WORKERS)) || 1))
  if (count === 1) {
    for (const excluded of folds) record(scoreFold(ids, rows, panel, excluded))
  } else {
    const entry = import.meta.url.endsWith('.ts') ? '../cli/fold-worker.ts' : './fold-worker.js'
    const workers = Array.from({ length: count }, (_, i) => new Worker(new URL(entry, import.meta.url), {
      workerData: { ids, reference, folds: folds.filter((_, j) => j % count === i) },
    }))
    try {
      await Promise.all(workers.map(worker => new Promise<void>((resolve, reject) => {
        worker.on('message', record)
        worker.on('error', reject)
        worker.on('exit', code => code ? reject(new Error(`Calibration worker exited with code ${code}`)) : resolve())
      })))
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()))
    }
    if (fits !== folds.length) throw new Error('Incomplete calibration folds.')
  }
  const tau = fitTemperature(scores, truth), nestedTau: Record<string, number> = {}
  const nested: number[][] = Array(panel.length)
  for (const environment of ENVIRONMENTS) {
    const inner = panel.flatMap((group, i) => group.environment !== environment ? [i] : [])
    const innerScores = inner.map(i => {
      const other = panel[i].environment
      return pairScores.get(`${Math.min(environment, other)}-${Math.max(environment, other)}`)!.get(i)!
    })
    nestedTau[environment] = fitTemperature(innerScores, inner.map(i => truth[i]))
    panel.forEach((group, i) => {
      if (group.environment === environment) nested[i] = softmax(scores[i], nestedTau[environment])
    })
  }
  const pooled = scores.map(row => softmax(row, tau))
  const metrics = { tau, nested_tau: nestedTau, raw: binaryMetrics(scores.map(row => softmax(row)), truth),
    pooled: binaryMetrics(pooled, truth), nested: binaryMetrics(nested, truth),
    confusions: nested.flatMap((row, i) => topIndex(row) !== truth[i]
      ? [{ truth: ids[truth[i]], prediction: ids[topIndex(row)] }] : [])
      .sort((a, b) => a.truth < b.truth ? -1 : a.truth > b.truth ? 1 : a.prediction < b.prediction ? -1 : a.prediction > b.prediction ? 1 : 0) }
  const gate = metrics.nested
  const passed = gate.binary_nll < gate.constant_binary_nll && gate.auc !== null && gate.auc > .75
  const head = { schema: 'shared-confidence-v2' as const, method: 'ranking-temperature' as const,
    // Older readers still consume the first-pass or original shortlist scores.
    tau: fitTemperature(first, truth), rerank_tau: fitTemperature(previous, truth), transition_tau: tau,
    binding: { base_sha256: artifact.base_sha256, reference_sha256: artifact.source_reference_sha256, model_ids: ids },
    calibration_run: run, fit_groups: panel.length, fit_environments: ENVIRONMENTS.length,
    scope: 'Closed-set reference calibration. No unknown-model probability, acceptance threshold or identity certificate.' }
  progress(`METRICS ${JSON.stringify({ tau, nested: gate, raw: metrics.raw, confusions: metrics.confusions })}`)
  return { passed, head }
}
