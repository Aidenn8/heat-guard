import Foundation

var failures = 0

func check(_ cond: Bool, _ name: String) {
    if cond { print("ok    \(name)") } else { print("FAIL  \(name)"); failures += 1 }
}
