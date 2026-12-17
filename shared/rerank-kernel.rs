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
    let Some(scores) = INPUT.with_borrow(|input| rerank::score(input)) else {
        return std::ptr::null();
    };
    OUTPUT.with_borrow_mut(|output| {
        *output = scores;
        output.as_ptr()
    })
}
