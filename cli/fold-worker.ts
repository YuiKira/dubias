import { parentPort, workerData } from 'node:worker_threads'
import { prepareReferenceRows } from '../shared/builder'
import { parseReference } from '../shared/reference'
import { scoreFold } from '../offline/calibrate'
import { referencePanel } from '../offline/reference'
import { prepareTrainingRows } from '../offline/train'

const { ids, reference, folds } = workerData as { ids: string[]; reference: Uint8Array; folds: number[][] }
const rows = prepareReferenceRows(parseReference(new TextDecoder().decode(reference)))
const panel = referencePanel(rows, ids)
const training = prepareTrainingRows(rows)
for (const excluded of folds) parentPort!.postMessage(scoreFold(ids, training, panel, excluded))
