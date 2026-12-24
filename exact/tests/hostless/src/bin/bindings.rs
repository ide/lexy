//! usage: bindings APP; prints the Swift types that Exact makes from the contract of the app's native module, for ../swift
use exact_module_schema::{codegen::generate_swift6, local, Target};

fn main() {
    let app = std::env::args().nth(1).expect("the app's folder");
    let schema = local::load(app.as_ref(), "local/lexy-host", Target::Ios).unwrap();
    for slice in &schema.slices {
        print!("{}", generate_swift6(&schema, &slice.name, "ExactModules").unwrap().content);
    }
}
