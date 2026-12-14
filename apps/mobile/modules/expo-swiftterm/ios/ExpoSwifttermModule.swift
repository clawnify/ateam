import ExpoModulesCore

public class ExpoSwifttermModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ExpoSwiftterm")

    Constant("supportsAutocorrect") { true }

    View(ExpoSwifttermView.self) {
      Events("onInput", "onSizeChange", "onOpenLink")

      // Point size of the terminal font. Mission Control tiles shrink it so a
      // whole agent screen fits a thumbnail; the full terminal keeps the default.
      Prop("fontSize") { (view: ExpoSwifttermView, size: Double?) in
        view.setFontSize(size)
      }

      // Apple autocorrect + QuickType for agent prompts (disabled on raw shells).
      Prop("autoCorrect") { (view: ExpoSwifttermView, enabled: Bool) in
        view.setAutoCorrect(enabled)
      }

      // Stream PTY bytes into the terminal. A view function (imperative) — not a
      // prop — so no chunk is ever dropped by RN prop-diffing.
      AsyncFunction("feed") { (view: ExpoSwifttermView, text: String) in
        view.feed(text)
      }
      AsyncFunction("blurKeyboard") { (view: ExpoSwifttermView) in
        view.blurKeyboard()
      }
      AsyncFunction("focusKeyboard") { (view: ExpoSwifttermView) in
        view.focusKeyboard()
      }
      AsyncFunction("resetInputBuffer") { (view: ExpoSwifttermView) in
        view.resetInputBuffer()
      }
    }
  }
}
