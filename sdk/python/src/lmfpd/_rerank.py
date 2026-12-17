"""Run the packaged WebAssembly kernel on the four leading candidates."""

from collections.abc import Sequence
from functools import lru_cache
from pathlib import Path
from threading import Lock

import numpy as np
import wasmtime

_lock = Lock()


@lru_cache(maxsize=1)
def _instance():
    store = wasmtime.Store()
    module = wasmtime.Module.from_file(store.engine, str(Path(__file__).with_name("rerank.wasm")))
    return store, wasmtime.Instance(store, module, []).exports(store)


def adjust(scores: np.ndarray, answers: Sequence[Sequence[int]], references: list[np.ndarray]) -> None:
    top = np.argsort(-scores, kind="stable")[:4]
    query = [v for answer in answers for v in (len(answer), *answer)]
    words = np.concatenate([[len(top)], *(references[i] for i in top), query]).astype("<u4")
    # Each call owns the instance's input and output buffers until the result is copied.
    with _lock:
        store, exports = _instance()
        offset = exports["allocate"](store, words.size)
        memory = exports["memory"]
        memory.write(store, words.tobytes(), offset)
        result = exports["adjust"](store)
        if not result:
            raise ValueError("Invalid reference groups for shortlist ranking.")
        changes = memory.read(store, result, result + 8 * len(top))
    scores[top] += np.frombuffer(changes, dtype="<f8")
