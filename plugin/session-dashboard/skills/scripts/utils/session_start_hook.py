#!/usr/bin/env python3
"""
SessionStart hook script for Claude Code.
Captures ITERM_SESSION_ID and Claude session_id mapping.

Input formats supported:
1. JSON via stdin: {"session_id": "xxx", ...}
2. Command line args (if any)
3. Environment variables
"""

import os
import sys
import json
import re
from datetime import datetime
from pathlib import Path


def get_cache_dir():
    """Get cache directory for session mappings."""
    # Use project-local cache directory or fall back to ~/.claude
    script_dir = Path(__file__).parent.parent
    cache_dir = script_dir / 'cache'

    # Try project-local first, then fall back to home directory
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
    except PermissionError:
        cache_dir = Path.home() / '.claude' / 'session-dashboard' / 'cache'
        cache_dir.mkdir(parents=True, exist_ok=True)

    return cache_dir


def get_iterm_session_id():
    """Get ITERM_SESSION_ID from environment."""
    return os.environ.get('ITERM_SESSION_ID', '')


def parse_session_start_input():
    """
    Parse SessionStart event input from stdin.

    Handles multiple formats:
    1. JSON object
    2. Plain text with session ID pattern
    """
    input_data = {}

    # Check if there's stdin data
    if sys.stdin.isatty():
        return input_data

    try:
        raw_input = sys.stdin.read().strip()
        if not raw_input:
            return input_data

        # Try JSON first
        try:
            input_data = json.loads(raw_input)
            return input_data
        except json.JSONDecodeError:
            pass

        # Try parsing plain text patterns
        # Pattern: "success: session_id" or "startup hook success: session_id"
        # Extract UUID-like pattern
        uuid_pattern = r'([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})'
        match = re.search(uuid_pattern, raw_input, re.IGNORECASE)
        if match:
            input_data['session_id'] = match.group(1)
            return input_data

        # Try colon-separated format: "status:session_id" or "matcher:status:session_id"
        parts = raw_input.split(':')
        if len(parts) >= 2:
            # Last part might be session ID
            last_part = parts[-1].strip()
            if re.match(r'^[a-zA-Z0-9_\-:]+$', last_part):
                input_data['session_id'] = last_part

    except Exception as e:
        print(f"Warning: Error parsing input: {e}", file=sys.stderr)

    return input_data


def extract_session_id(input_data):
    """
    Extract session_id from SessionStart event input.

    The input format from SessionStart hook typically contains:
    - session_id: The Claude Code session identifier
    """
    if not input_data:
        return None

    # Try common field names for session ID
    session_id = (
        input_data.get('session_id') or
        input_data.get('sessionId') or
        input_data.get('id') or
        input_data.get('claude_session_id')
    )
    return session_id


def save_mapping(iterm_session_id, claude_session_id, cache_dir, extra_data=None):
    """
    Save the mapping between ITERM_SESSION_ID and Claude session_id.

    Creates two files:
    1. A mapping file: {iterm_session_id}.json
    2. An index file: sessions_index.jsonl (append-only log)
    """
    mapping = {
        'iterm_session_id': iterm_session_id,
        'claude_session_id': claude_session_id,
        'timestamp': datetime.now().isoformat(),
        'pid': os.getpid()
    }

    if extra_data:
        mapping['extra'] = extra_data

    # Save individual mapping file using iterm_session_id
    if iterm_session_id:
        safe_name = iterm_session_id.replace('/', '_').replace('\\', '_')
        mapping_file = cache_dir / f'{safe_name}.json'
        with open(mapping_file, 'w') as f:
            json.dump(mapping, f, indent=2)

    # Also create a mapping using claude_session_id for reverse lookup
    if claude_session_id:
        safe_name = claude_session_id.replace('/', '_').replace('\\', '_')
        reverse_mapping_file = cache_dir / f'claude_{safe_name}.json'
        with open(reverse_mapping_file, 'w') as f:
            json.dump(mapping, f, indent=2)

    # Append to index file (for easy querying)
    index_file = cache_dir / 'sessions_index.jsonl'
    with open(index_file, 'a') as f:
        f.write(json.dumps(mapping) + '\n')

    return mapping


def main():
    """Main entry point for SessionStart hook."""
    # Get ITERM_SESSION_ID from environment
    iterm_session_id = get_iterm_session_id()

    # Parse SessionStart event input from stdin
    input_data = parse_session_start_input()
    print('>>>>', input_data)

    # Extract Claude session_id
    claude_session_id = extract_session_id(input_data)

    # Get cache directory
    cache_dir = get_cache_dir()

    # Save mapping
    mapping = save_mapping(
        iterm_session_id,
        claude_session_id,
        cache_dir,
        extra_data=input_data if input_data else None
    )

    # Output success message (this will appear in hook output)
    print(f"SessionStart hook: captured ITERM_SESSION_ID={iterm_session_id}, claude_session_id={claude_session_id}")

    # Return success
    return 0


if __name__ == '__main__':
    sys.exit(main())