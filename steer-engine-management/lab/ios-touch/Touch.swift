import XCTest

// 唯一可执行的测试来自 Worker。场景通过数据加载，不拼接 Swift、谓词或命令行。
final class Touch: XCTestCase {
    struct Plan: Decodable {
        let bundle: String
        let steps: [[String]]
        let receipt: String
        let starts: [Int]
    }
    private func onScreen(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
        guard element.exists else { return false }
        return !element.frame.isEmpty && app.frame.intersects(element.frame)
    }
    private func scroll(to name: String, in app: XCUIApplication) {
        let query = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier == %@ OR label == %@", name, name))
        for attempt in 0...9 {
            if query.allElementsBoundByIndex.contains(where: { onScreen($0, in: app) && $0.isHittable }) {
                return
            }
            if attempt == 9 { break }
            if attempt < 5 { app.swipeUp() } else { app.swipeDown() }
        }
        XCTFail("Requested element not visible after scrolling")
    }
    func testJourney() throws {
        continueAfterFailure = false
        let plan = try JSONDecoder().decode(Plan.self, from: Data(base64Encoded: "__PLAN_BASE64__")!)
        let app = XCUIApplication(bundleIdentifier: plan.bundle)
        app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        for (index, step) in plan.steps.enumerated() {
            let name = step.count > 1 ? step[1] : ""
            print("STEER_TOUCH_\(plan.receipt)_STEP_\(index+1)")
            if plan.starts.contains(index) {
                app.terminate()
                app.launch()
            }
            let currentCase = plan.starts.lastIndex(where: { $0 <= index })
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 6))
            switch step[0] {
            case "tap", "button":
                let button = app.buttons[name].firstMatch
                XCTAssertTrue(button.waitForExistence(timeout: 6))
                if step[0] == "tap" { button.tap() }
                else if currentCase != nil { XCTAssertTrue(onScreen(button, in: app)) }
            case "input", "value":
                let field = app.textFields.matching(
                    NSPredicate(format: "placeholderValue BEGINSWITH %@ OR identifier == %@", name, name)
                ).firstMatch
                XCTAssertTrue(field.waitForExistence(timeout: 6))
                if step[0] == "input" {
                    field.tap()
                    field.typeText(step[2])
                } else {
                    if currentCase != nil { XCTAssertTrue(onScreen(field, in: app)) }
                    XCTAssertEqual(field.value as? String, step[2])
                }
            case "visible":
                let labels = app.descendants(matching: .any).matching(
                    NSPredicate(format: "label CONTAINS %@", name)
                )
                XCTAssertTrue(labels.firstMatch.waitForExistence(timeout: 6))
                if currentCase != nil {
                    XCTAssertTrue(labels.allElementsBoundByIndex.contains(where: { onScreen($0, in: app) }))
                }
            case "label":
                let item = app.descendants(matching: .any).matching(identifier: name).firstMatch
                XCTAssertTrue(item.waitForExistence(timeout: 6))
                XCTAssertTrue(onScreen(item, in: app))
                XCTAssertEqual(item.label, step[2])
            case "scrollTo": scroll(to: name, in: app)
            case "reopen":
                app.terminate()
                app.launch()
            default: XCTFail("Unknown step")
            }
            if let slot = currentCase,
               index + 1 == plan.steps.count || plan.starts.contains(index + 1) {
                XCTAssertEqual(app.state, .runningForeground)
                let image = XCTAttachment(data: app.screenshot().pngRepresentation, uniformTypeIdentifier: "public.png")
                image.name = "Steer-\(plan.receipt)-\(slot)-proof"
                image.lifetime = .keepAlways
                add(image)
            }
        }
        print("STEER_TOUCH_\(plan.receipt)_DONE")
    }
}
