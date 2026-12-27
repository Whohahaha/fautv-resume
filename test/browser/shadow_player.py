"""Resume with the <video> inside a custom element's shadow root, as on FAU.tv since its Video.js 10 player.
Run with Python Playwright and installed Chrome. Offline, no server.
Pass another script path to compare versions."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import wave

from playwright.sync_api import sync_playwright

script = Path(sys.argv[1] if len(sys.argv) > 1 else
              Path(__file__).resolve().parents[2] / 'fautv-resume.user.js').read_text()
KEY = 'faututv2:s/a'

# The element is upgraded after the userscript has started, and that changes nothing in the light DOM.
HTML = """<video-player><hlsjs-video data-src="silent.wav"></hlsjs-video></video-player>
<script>
  const define = () => customElements.define('hlsjs-video', class extends HTMLElement {
    constructor() { super(); this.attachShadow({mode: 'open'}); this.fill(); }
    fill() {
      this.shadowRoot.innerHTML = '<video muted preload="auto"></video>';
      window.v = this.shadowRoot.firstChild;
      v.src = this.dataset.src;
    }
  });
</script>"""


def main(browser, url):
    page = browser.new_context(offline=True).new_page()
    page.set_default_timeout(8000)
    errors = []
    page.on('pageerror', lambda error: errors.append(error))

    def read():
        return page.evaluate('key => JSON.parse(localStorage.getItem(key))', KEY)

    def start():
        # Only the episode URL is substituted. Media, shadow DOM and storage are native.
        page.evaluate('(location => {\n' + script + '\n})({pathname:"/series/s/a",hash:"",origin:"file://"})')
        page.wait_for_timeout(600)      # past the page observer's debounce
        page.evaluate('define()')
        page.wait_for_function('v.readyState >= 1')
        page.wait_for_timeout(1200)     # one player scan

    page.goto(url)
    start()
    page.evaluate('v.play()')
    page.evaluate('v.currentTime = 40')
    page.wait_for_function('!v.seeking && v.currentTime > 40.2')
    page.evaluate('v.pause()')
    page.wait_for_timeout(200)
    saved = read()
    assert saved and 40 < saved['t'] < 45 and not saved['done'], f'not saved: {saved}'

    page.reload()
    start()
    at = page.evaluate('v.currentTime')
    assert abs(at - saved['t']) < 0.05, f'reopened at {at}, saved {saved}'
    print('resumed at', at)

    # The player replaces its inner video without touching the page.
    page.evaluate("document.querySelector('hlsjs-video').fill()")
    page.wait_for_function('t => Math.abs(v.currentTime - t) < 0.05', arg=saved['t'])
    page.evaluate('v.currentTime = v.duration - 0.3')
    page.evaluate('v.play()')
    page.wait_for_function('v.ended')
    page.wait_for_timeout(200)
    assert read()['done'], read()
    assert not errors, errors
    print('replaced player resumed and finished', read())


with TemporaryDirectory() as tmp, sync_playwright() as pw:
    root = Path(tmp)
    with wave.open(str(root / 'silent.wav'), 'wb') as audio:
        audio.setparams((1, 2, 8000, 0, 'NONE', ''))
        audio.writeframes(bytes(8000 * 2 * 120))
    (root / 'index.html').write_text(HTML)
    browser = pw.chromium.launch(channel='chrome', args=['--autoplay-policy=no-user-gesture-required'])
    print('Chrome', browser.version)
    main(browser, (root / 'index.html').as_uri())
    browser.close()
