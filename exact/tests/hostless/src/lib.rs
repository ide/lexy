//! The compiled app without a device. Every suite is a module of one test program, which links Exact's engine once and
//! runs their tests in parallel.
#![cfg(test)]
mod app;
mod closed_cards;
mod fakes;
mod layout;
mod pending;
mod phone;
mod settings;
mod sign_in;
mod sources;
mod support;
mod wake;
