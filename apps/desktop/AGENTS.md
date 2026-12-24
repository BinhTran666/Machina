# Desktop

Keep visual tokens in src/design-system and behavior under the owning feature. Access another feature through its public entry. Keep the injected picker bundle isolated from the trusted shell. Generated bindings have a single Rust owner.

Verify UI changes in the native shell when they depend on IPC or native layout. Browser preview cannot prove native permissions, focus transfer or DPI behavior.
