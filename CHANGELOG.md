# Changelog

## 1.2.6

**An `optOut()` could be lost when your site was open in two tabs. Version 1.2.6 closes this for a visitor who changes from one tab to the other.** The visitor had opted out before, one tab had just called `optIn()`, and then the other tab called `optOut()`. Events could go on being sent, and after a reload recordings could start again too. We saw this in 1.0.7, 1.2.2, 1.2.4 and 1.2.5, and did not test the other versions. So please update, if you install the SDK from npm. With the script tag, you get the new version without a change.

- An `optOut()` is now stored and reaches the other open tabs in this case too. It holds until the next `optIn()`. For what is left, see "Not solved yet".
- If another tab calls `optIn()` while the page that called `optOut()` is still busy, or less than about 50 ms after that, the opt-out usually wins, even if the opt-in came last.
- If your site calls `optOut()` on every page load and `optIn()` right after it, and several tabs load at the same moment, the visitor can stay opted out. Call `optOut()` only when the visitor says no. To start opted out, use `data-opt-out` on the script tag, or `optOut: true` with the npm package.

**Visits could be shown under the wrong person after `reset()`, when the clock of the device had been ahead and was then corrected.** This is fixed, if the clock was ahead by less than a day. It could happen in three ways:

- **The browser closes or crashes early in `reset()`:** the visits after it went to the person who was signed in before. New in 1.2.5.
- **The browser closes or crashes a moment later in `reset()`:** a visit of that earlier person, from before they signed in, could also be shown under the next person who signs in. New in 1.2.5.
- **Your site runs on several subdomains:** after a complete `reset()`, the visits of the next person on another subdomain, before they signed in, could go to the person before. This lasted until the clock had passed the old, wrong time. 1.2.4 does this too.

Not solved yet:

- If a script, such as a consent tool, calls `optIn()` in one tab and `optOut()` in another within about a millisecond, and the page that called `optOut()` gets busy right after it, the opt-out can still be lost after a reload, as with 1.2.5.
- If your page cancels all its timers right after `optOut()`, an `optIn()` in another tab is undone, as long as this page stays open without a reload and does not call `optIn()` itself.
- If your own consent tool runs in several tabs and calls `optIn()` after the visitor's last "no", for example because it lost that "no" itself, the SDK cannot tell this call from a real opt-in, and it opts the visitor in.
- If the browser closes or crashes in the middle of an `optOut()` that repeats an earlier one, a next page with an older version of the SDK, or with the recorder's own script tag before the SDK, can miss the opt-out. So use 1.2.6 on all pages of your site.
- On pages with only the recorder tag, `sequentialReplay.optOut()` does not have this repair yet.
- If the clock was ahead by a day or more, all three cases of `reset()` can still happen, as with 1.2.5.
- If your site is open in several tabs or runs on several subdomains, and the browser closes or crashes in the middle of `reset()`, a visit can still be shown under the wrong person, or stay without a person. If the clock was corrected too, this can happen after some orders of calls where it did not with 1.2.5.
- The other points under 1.2.5 and 1.2.4 still apply.

Also:

- The `localStorage` key `__sq_opt` can now hold `2` for a moment. It means the same as `1`: the visitor has opted out. If your own code reads this key, treat both as an opt-out.
- If you have to go back, use 1.2.5. Both faults above are then back.

## 1.2.5

When the browser closes or crashes in the middle of a call, or while a page loads, more visits are now shown under the right person:

- **`reset()`:** the next page now finishes a `reset()` that was cut off. Before, the visits after it could stay without a person. If the browser closes at the very start of `reset()`, it is still as if you had not called it. For a visitor who was identified before this update, the old behaviour can remain until they are identified again after a `reset()`, with other properties or after an `optOut()`.
- **`identify()`:** the visits before it are now shown less often under the next person who logs in on that browser. More often than before, they stay without a person instead.

Rarely worse than with 1.2.4:

- Your site is open in two tabs or runs on several subdomains, and the browser closes or crashes in the middle of `reset()`: a visit is linked wrongly a little more often.
- The browser closes or crashes in the middle of `identify()`, `optOut()` or, very rarely, `optIn()`: more visits stay without a person.
- Your site is open in several tabs, and one of them calls `reset()`, `optOut()` or `optIn()`: after a few orders of calls, a visit stays without a person, or is shown under the next person who logs in.
- Your own code clears the local storage, does not call `reset()`, and calls `identify()` again for the same person: the first visit of the next person can stay with the person before. If it clears the cookies too, a visit can stay without a person. Call `reset()` when a person signs out, also if you clear the storage.
- The local storage is almost full: two people are shown as one person less often than with 1.2.4, but in some cases a visit can be shown under the wrong person where it was not before.

Not solved yet: of the points under "Not solved yet" of 1.2.4, the last one is solved: two tabs, and a crash in the middle of `optIn()`. The two before it, about a crash in the middle of a call, happen less often now in total; the list above names the calls after which more visits stay without a person. The others still apply. The most important one: when your site is open in several tabs or runs on several subdomains, a visit can still be linked to the wrong person, or to nobody.

**Use 1.2.5 on all pages of your site. If you have to go back, go back to 1.2.4, not to 1.2.3.** With 1.2.3 on some pages, or after 1.2.5, two people can be shown as one person. In our tests, this did not happen between 1.2.4 and 1.2.5, in either direction, unless the local storage was almost full.

Also:

- The `localStorage` key `__sq_ith` now also holds a hash of the user id alone. If one person is identified after another without a `reset()`, it can also hold a hash of the earlier person's user id. The SDK never sends it. If your privacy or cookie text describes this key, check that text.
- On-screen messages (`$ui_message`) are off unless Sequential has switched them on for your project. Where they are on, the SDK now also notices more refused inputs, for example when the browser does not send a form because a field is empty, and takes fewer good messages for errors. It still sends only facts about the message, such as its kind, tone and length, never its text and never what the person typed. If another person is identified at that same moment, a message can count for that person. If `optIn()` follows right after `optOut()`, a message that a click before the `optOut()` caused can still be sent; 1.2.4 does this too, with the messages that it notices.
- The script is larger: about 16 KB as our CDN sends it, about 14.5 KB before.

## 1.2.4

When `identify()` names more than one person on a browser and `reset()` is not called in between:

- After `optOut()` and then `optIn()` on the same page, the SDK now still knows that the visitor was identified. Before, when `identify()` then named another person, the first person's id was sent as the anonymous id of the second person, and the `__sq_ctx` cookie named the first person. The next page could also send the first person's anonymous id as belonging to the second. That is fixed too, also for people whom an earlier page had named, if that page already used 1.2.4.
- `identify()` no longer sends a user id as an anonymous id. Before, this could also happen when another tab had called `reset()` or `optOut()`, or when an old version had stored the user id. One exception, also to the point above: if a user id is a UUID of version 7, and an older version of the SDK stored it without the mark that says it is a person's, or stored it as an anonymous id, this version cannot tell it from an anonymous id. It can then still send it as one. With 1.2.3, this happens after `optOut()` and then `optIn()`.
- If `identify()` named two people before the SDK had loaded, the next page no longer sends the first person's anonymous id as belonging to the second, if the page before it already used 1.2.4.

Not solved yet:

- When `identify()` names different people, and your site is open in several tabs or runs on several subdomains, an anonymous visit can still be linked to the wrong person, or to nobody. Calling `reset()` when a person signs out makes a wrong link rarer there, but does not rule it out.
- With one tab, a wrong link is still possible when the browser keeps the site's cookies but not its local storage: because it blocks local storage, or because only local storage was deleted.
- If `optOut()` drops the first person's `identify()` before it was sent, and `identify()` then names somebody else and later the first person again, the first person's anonymous visit can stay without a person. 1.2.3 could still link it later, to the right or to the wrong person.
- The update does not take back a wrong link that an older version has already sent. In some cases, two people whom Sequential showed separately before are shown as one person after the update.
- If you go back from 1.2.4 to 1.2.3, or if some pages of your site still use 1.2.3, Sequential can show two people as one person, or a visit under the wrong person, where it would not with 1.2.3 alone. So use 1.2.4 on all pages of your site.
- If the browser closes or crashes in the middle of a call, for example `reset()`, or while a page loads, a visit can stay without a person. This happens more often than with 1.2.3: when it is not certain whose visit it is, this version links it to nobody instead of to somebody who may be wrong.
- If the browser closes or crashes at the very start of `identify()`, it can be as if you had not called it. The visits before it can then be shown under the next person who logs in on that browser. This happens more often than with 1.2.3.
- One more case can lose a link that 1.2.3 kept. Your site is open in two tabs, and the visitor has opted out. One tab opts in, and then the browser closes or crashes in the middle of `optIn()` in the other. If `reset()` then runs on another subdomain, what the SDK recorded in that browser while nobody was identified can stay without a person. This is true for the time before the crash, also in a visit in which somebody was identified later, and for the time after it, until somebody is identified again. It is then shown as one visitor, and a later `identify()` does not link it to a person.

Also:

- If a user id is a UUID of version 7, the next page after `optOut()` and `optIn()` now still knows that the visitor was identified, apart from the exception for older versions above. Before, that page took the user id for an anonymous id, and could link it to the visitor's anonymous id or to the user id of another person.
- If the browser closed or crashed in the middle of `reset()`, the next person on that browser could be shown as the same person as the one before. With 1.2.4, this did not happen in any of our tests.
- If the browser closes or crashes in the middle of `optIn()`, the visitor stays opted out, unless another tab has already opted in. `optOut()` now stores the choice before it deletes anything. From then on the opt-out counts, also if the browser closes or crashes, and the next page on the same subdomain that uses 1.2.4 deletes what is still stored.
- An event is now sent as it was when you called `capture()` or `identify()`. Before, if a nested object or an array in its properties changed before the request, the change was sent too, and if an object became circular before the request, the SDK dropped every event of that request. A call made before the SDK has loaded is copied when the SDK loads.
- When `identify()` was called before the SDK had loaded, the SDK now remembers that it sent the link from the visitor's anonymous id to the person, as it does after a later call. Before, the next page could send the same link a second time.

## 1.2.3

- **If your page uses the npm package with `optOut: true` and also loads the recorder with its own script tag, change that tag:** add `data-opt-out` to it, or remove it, because the package loads the recorder itself. Before, that recorder recorded visitors who had not agreed. Now the package holds a recorder that starts after it. If the tag runs before the package, the recorder can go on until it next sends. Once it has stopped, it stays stopped on that page, also after a later `optIn()`. With the default settings, it sends within about 10 seconds after it has recorded something. If your project sets a longer upload interval or minimum duration, this can take up to about 60 seconds. In a background tab, it can take longer. If `optIn()` comes before the recorder has stopped, it goes on, and it also sends what it recorded before the `optIn()`. So without the change, you can record visitors who have not agreed yet, and lose recordings of visitors who agree.
- After `optOut()`, the SDK no longer sends events that it captured before it. Before, it could still send them, or something else from before it, in six cases:
  - a request had failed, and the SDK was waiting to try it again;
  - Sequential's answer asked the SDK to wait, and it arrived after the `optOut()`;
  - with the install snippet, `optOut()` was called before the SDK had loaded, after a `flush()` or after enough events to fill a request;
  - `optIn()` came right after `optOut()`, while the SDK was still measuring a rage click or a dead click;
  - `optIn()` came right after `optOut()`, before the SDK had loaded its settings: the first pageview could carry the address that the page had before the `optOut()`;
  - `optIn()` came after `optOut()` on the same page, and the tab still held the recording of an earlier short page: that recording was sent.

  A request that had already started is not recalled.

- The SDK now reads the stored choice before each request that sends events. So when a page runs two copies of this version, `optOut()` on one of them also stops the other, unless the browser blocks storage or `optIn()` follows before the other copy's next request. The other copy then stays stopped until the next page load or its own `optIn()`: an `optIn()` on the first copy does not start it. Before, the other copy went on sending until the next page load.
- When `optOut()` was called where this copy of the SDK had not noticed it yet, `optIn()` now first drops everything that this copy had captured and not sent. Before, events from during the opt-out could be sent in two cases: another copy of the SDK on the same page had called `optOut()`, or `optOut()` was called on another page, the visitor went back, and the restored page called `optIn()` at once. If the session recorder had started on that page, it stays stopped there until the next page load.
- Not changed: properties set with `register()` before or during an opt-out stay in the page's memory, and are sent with the events after an `optIn()` on the same page. Call `unregister()` or `reset()` to remove them.
- With the npm package's `optOut: true`, errors that the install snippet kept from before an `optIn()` are no longer sent after it, if the recorder starts after that `optIn()`.
- `optIn()` right after `optOut()` now holds in the tab that calls it when the site is also open in another tab. Before, the other tab could opt the visitor out again.
- A rage click or a dead click made while the visitor is opted out is no longer sent when `optIn()` follows at once.
- `optOut()` now also deletes the recorder's own keys in `sessionStorage`. Before, one of them kept the session id until the tab was closed. A tab that was on another site during the `optOut()` deletes them when it next loads the SDK, if the visitor is still opted out then. If the visitor has opted in again by then, that tab keeps them, and it can still send the recording of a page that the visitor left early. A recorder that was still starting could also write a key after the `optOut()`: `__lx_replay_full` (`1` or `0`, no id), or, when the page loads the recorder with its own script tag, `__lx_replay_sid` (a new session id). An update of the recorder, which does not need this version, ends that. If a page still ran the older recorder, the SDK deletes these keys at its next load in that tab, if the visitor is still opted out.
- When `optOut()` was called while the SDK was loading its settings, and the settings arrived before a later `optIn()` on the same page, that `optIn()` now loads the settings again and starts autocapture and the session recorder. Before, they started only on the next page load.
- `optIn()` and then `optOut()`, both called before the SDK had loaded, no longer make the SDK ask for its settings.
- When `optIn()` was called before the SDK had loaded, the SDK asked for its settings twice and added the recorder's script twice. Now it does both once.
- `optOut()` now stops the session recorder first, before it deletes the stored ids and saves the choice.

## 1.2.2

- `optOut()` now also empties the errors that the install snippet keeps for the session recorder until the recorder starts. Before, if `optIn()` came later on the same page and the recorder started after it, the recorder could send errors kept before the `optOut()`. Now none of them is sent after the `optOut()`. An install without the snippet, or with an older snippet, is unchanged. Nothing else changed.

## 1.2.1

- `$nav_dir` and `$nav_user` are now sent only in Chromium-based browsers, recognised by two features rather than by the user agent: there is no `WebKitPoint`, and `CSS.supports('-webkit-app-region', 'drag')` is true. Safari, every browser on iOS and Firefox do not send them. Version 1.2.0 also sent them in Safari and in every browser on iOS, which use WebKit, and there they could be wrong. Where the check cannot run, neither is sent. `$nav` and the pageview are unchanged. Nothing about the check is sent.

## 1.2.0

- A pageview made by moving through the browser's history now also says which way, and who moved, in browsers whose
  Navigation API names both history entries of the move. `$nav_dir` is `back` or `forward`, or empty when the browser
  does not say. `$nav_user` is `true` when the person used the browser's Back or Forward, and `false` when the page's
  own script moved through the history (for example `history.back()`). `$nav_user` is sent only together with a
  `back` or `forward` direction. Both are on the one pageview that the move makes, also when the page's router answers
  it with its own history change. `$nav` is unchanged. On every other pageview, and in browsers without the Navigation
  API, neither is sent.

## 1.1.1

- Each request that sends events now carries the SDK's name and version, `sequential-js` and `1.1.1`, so Sequential
  can tell which versions are in use. They depend only on the version of the SDK, never on the visitor. Sequential
  stores them on each of those events as `$lib` and `$lib_version`, the keys PostHog's SDKs use. If page code sets
  `$lib` or `$lib_version` on an event, Sequential drops it.

## 1.1.0

- The SDK keeps each visitor's anonymous id in a first-party cookie on your site's own domain, named `__sq_id_` and an 8-character code for your project, so a visitor who moves between your subdomains counts as one person. It is on by default. To keep a separate id on each subdomain, pass `cookie: false`. To choose the cookie's domain, pass `cookieDomain`. See https://www.usesequential.com/docs/sequential#the-visitor-cookie.
- An anonymous id ends 13 months after it was made, also with `cookie: false`. The visitor then gets a new anonymous id.
- A new `localStorage` key, `__sq_clm`, holds the cookie's id that this host already linked to an identified person. `reset()` and `optOut()` delete it.
- `reset()` also writes the new anonymous id into the cookie, so every subdomain starts the new visitor.

## 1.0.7

- A card number of 15 or 16 digits that passes the Luhn check is now removed in more cases when other digits and
  separators come right before or after it (for example a date or a phone number in front of it). Before, in some of
  these cases such a card number could be sent. When a card number is found inside a longer run of digits and
  separators, as in an IBAN, the whole run is removed, never only part of it. A card number joined to other digits with
  no separator between them is still sent.
- `optOut()` also deletes `__lx_hu`, the session storage key in which the replay recorder notes the page addresses it
  sent heat for.

## 1.0.6

- A click made by a script on the page, not by the person, is recorded only when it forwards the person's own tap, click
  or key press: on the element the person touched or one that contains it, within 1 second, and once per gesture. Before,
  any script click within 1 second of the person's last tap counted, and the touch that ends each scroll counted as a tap,
  so a page that clicked an element in a loop while the person scrolled sent a stream of clicks. A library that forwards a
  tap on a `<label>` to its form control (FastClick) no longer sends a click for that tap.

## 1.0.5

- On-screen messages (`$ui_message`) count only what the person can see. A region that is `display:none`,
  `visibility:hidden` or `collapse`, marked `aria-busy="true"` (still loading), or visually hidden (positioned absolutely or
  fixed and at most 1 pixel wide or high, as `.sr-only` classes do) sends nothing, and text inside such a part of a region is
  not read. A loading skeleton announced to screen readers is no longer sent as a message. Styles are read only for a region
  whose text just changed, never for every element on the page.

## 1.0.4

- The person's own pointerup, touchend or keydown is noted on the window, before any handler of the page runs. So a click
  that a page's own key or tap handler makes at once (for example on a `role="button"`) is recorded, also on a browser
  without `navigator.userActivation`, when that handler was added before the SDK.
- On-screen messages (`$ui_message`), off unless the project is switched on by Sequential: for 3 seconds after a click,
  a submit or an Enter, and once 1.5 seconds after a page load or route change, an announced message (`role="alert"`,
  `role="status"`, `aria-live`), a control marked `aria-invalid`, or an error-styled line in a form is sorted into a class
  from the project's patterns. Only the class and structure are sent (kind, tone, the form or section it is near, the
  window, a length band), never the text or any hash of it. Nothing under `data-sq-private` or `data-sq-mask`. At most
  one per message per 10 seconds, 10 per page view and 30 per minute.
- An element id is sent only when it is a plain token (letters, digits, `_` and `-`, at most 128 characters), in
  `$el_id`, the form's `form` and every selector. An id that holds text (a name, an order number, spaces), a generated
  `:r1:` id, or a longer one counts as no id, so the selector is the id-less path. Dead-click and rage-click cases on such
  controls start a new case once, from this release.

## 1.0.3

- A click that a script makes (`el.click()`, `dispatchEvent`; the browser marks it `isTrusted: false`) is recorded only
  while the person acts: while the page has transient user activation, or within 1 second of the person's own
  pointerup, touchend or keydown. So a tap or key that the page forwards as its own click (FastClick on iOS, a key
  handler on a `role="button"`) is still recorded, and a script that clicks on a timer from page load is not: no
  `$click` and no dead click. A browser that does not set `isTrusted` is unchanged.
- At most 5 `$click` per element per second, on a monotonic clock. A faster loop on one element, even with events the
  browser trusts, sends no more. Rage and dead clicks are unchanged.
- A dead click on an option that was already selected carries `$el_state: 'selected'`.

## 1.0.2

- The package now holds the same code as the script tag of 3 November 2026. Changes since 1.0.0:
  - Back or Forward is recorded as a pop, also when the app's router answers it with `replaceState`, and a hash-route
    link is recorded as a push. Without the Navigation API, both are recorded as unknown.
  - A `replaceState` that changes only the query is not a pageview.
  - A click sends the element's `aria-label` (`$el_label`) and its link target (`$el_href`).
  - A person's id is never sent as `$anon_distinct_id`; a second sign-in on one browser no longer moves the first
    person's history.
  - `optOut()` also deletes the recorder's `__lx_replay_sample`, and another tab's `optOut()` opts this tab out at once.
  - A held batch is sent again after each pause, as its own request, for up to 5 minutes.
  - The account-menu privacy check no longer treats every "profile" as account UI.
  - In a URL, the user info is removed up to the last `@` of the authority, so a password that contains `@` no longer
    leaves its end in the URL.
  - The "no data-key" and "no data-api" console lines say how to configure without attributes.

## 1.0.1

- README only: where the key comes from when there is no account yet (a trial that a coding agent creates with one call). No code change.

## 1.0.0

- First release: `init(options)` and `VERSION`. The SDK code is `sequential.js`, the file the script tag loads, with
  the same behaviour: autocapture, session replay, identify, accounts, opt-out (no id or session value stored before
  opt-in or while opted out) and the context cookie `__sq_ctx`.
