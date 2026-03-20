# !/user/bin/env python3
# >> echo $ITERM_SESSION_ID

import iterm2
import sys

async def main(connection):
    if len(sys.argv) != 2:
        print(f"Usage: {sys.argv[0]} <session_id>")
        sys.exit(1)
    
    target = sys.argv[1]
    if ':' in target:
        target = target.split(':')[1]
    app = await iterm2.async_get_app(connection)

    for window in app.terminal_windows:
        for tab in window.tabs:
            for session in tab.sessions:
                session_id = session.session_id

                if target in session_id:
                    await window.async_activate()
                    await tab.async_select()
                    await session.async_activate()
                    print(f'✓ Activated session {session_id}')
                    return
    print(f'✗ Could not find session {target}')
    sys.exit(1)

iterm2.run_until_complete(main, retry=True)