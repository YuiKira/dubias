//! Small synchronous interface to the same kernel used by the native Rust SDK.
//! A host instance handles one request at a time. Pointers refer to its own memory.
#[path = "../sdk/rust/src/numeric.rs"]
mod numeric;
#[path = "../sdk/rust/src/rerank/mod.rs"]
mod rerank;

use std::cell::RefCell;
thread_local! {
    static INPUT: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate(words: usize) -> *mut u32 {
    INPUT.with_borrow_mut(|input| {
        input.resize(words, 0);
        input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn adjust() -> *const f64 {
    run(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn adjust_v2() -> *const f64 {
    run(true)
}

fn run(transitions: bool) -> *const f64 {
    let Some(scores) = INPUT.with_borrow(|input| rerank::score(input, transitions)) else {
        return std::ptr::null();
    };
    OUTPUT.with_borrow_mut(|output| {
        *output = scores;
        output.as_ptr()
    })
}

// The browser persists only the numeric rows of a reference triple. Derive their
// shape from the first real triple, never from lengths supplied by local storage.
#[derive(Default)]
struct Snapshot {
    widths: Vec<Vec<usize>>,
    values: Vec<f64>,
}
thread_local! {
    static SNAPSHOT: RefCell<Snapshot> = RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn prepare_reference() -> usize {
    INPUT.with_borrow(|input| {
        let mut words = input.as_slice();
        let Some(group) = rerank::group(&mut words, true) else {
            return 0;
        };
        if !words.is_empty() {
            return 0;
        }
        SNAPSHOT.with_borrow_mut(|snapshot| {
            if snapshot.widths.is_empty() {
                snapshot.widths = group
                    .iter()
                    .map(|block| block.iter().map(Vec::len).collect())
                    .collect();
            }
            snapshot.values.clear();
            for row in group.iter().flatten() {
                snapshot.values.extend_from_slice(row);
            }
            snapshot.values.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn reference_buffer() -> *mut f64 {
    SNAPSHOT.with_borrow_mut(|snapshot| snapshot.values.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn restore_reference() {
    SNAPSHOT.with_borrow(|snapshot| {
        INPUT.with_borrow(|key| {
            rerank::cached_reference(key, || {
                let mut values = snapshot.values.as_slice();
                snapshot
                    .widths
                    .iter()
                    .map(|block| {
                        block
                            .iter()
                            .map(|&width| {
                                let (row, rest) = values.split_at(width);
                                values = rest;
                                row.to_vec()
                            })
                            .collect()
                    })
                    .collect()
            });
        });
    });
}
