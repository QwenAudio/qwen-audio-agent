"""Exercise the JSONL loop without installing VoiceMem or calling a model."""

import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import patch

import server


class SidecarTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def run_requests(self, memory, requests):
        lines = ''.join(json.dumps({"id": i, "method": method, "params": params}) + '\n'
                        for i, (method, params) in enumerate(requests))
        output = io.StringIO()
        with patch.object(server, 'load_voicemem', return_value=(memory, str)), \
             patch.object(sys, 'argv', ['server.py', '--state-dir', str(self.root)]), \
             patch.object(sys, 'stdin', io.StringIO(lines)), patch.object(sys, 'stdout', output):
            server.main()
        responses = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertCountEqual([r['id'] for r in responses], range(len(requests)))
        return responses

    def test_other_owner_can_recall_before_observation_and_queued_flush_finish(self):
        started = Event()
        recalled = Event()
        calls = []

        class Memory:
            def __init__(self, user_id, **kwargs):
                self.owner = user_id

            def ingest(self, text, session_id):
                started.set()
                if not recalled.wait(3):
                    raise TimeoutError('recall queued behind unrelated observation')
                calls.append('ingested')

            def classify(self, query):
                return SimpleNamespace(slots=[], entities=[])

            def search(self, query, **kwargs):
                if not started.wait(3):
                    raise TimeoutError('observation did not start')
                recalled.set()
                return self.owner

            def flush(self):
                calls.append(self.owner)

        responses = self.run_requests(Memory, [
            ('observe', {'ownerId': 'a', 'messages': [{'role': 'user', 'content': 'tea'}]}),
            ('flush', {'ownerId': 'a'}),
            ('recall', {'ownerId': 'b', 'query': 'drink'}),
            ('close', {}),
        ])
        self.assertEqual(responses[-1], {'id': 3, 'result': {'closed': True}})
        by_id = {r['id']: r for r in responses}
        self.assertNotIn('error', by_id[0])
        self.assertEqual(by_id[2]['result'], 'b')
        self.assertEqual(calls[:2], ['ingested', 'a'])
        self.assertCountEqual(calls[2:], ['a', 'b'])

    def test_concurrent_writes_survive_restart_and_eof(self):
        class Memory:
            def __init__(self, **kwargs):
                self.messages = []

            def ingest(self, text, session_id):
                self.messages.append(text)

        message = {'role': 'user', 'id': 'same-id', 'content': 'tea'}
        requests = [('observe', {'ownerId': str(i), 'messages': [message]}) for i in range(12)]
        for expected in (True, False):
            for response in self.run_requests(Memory, requests):
                self.assertEqual(response['result']['observed'], expected)

    def test_burst_larger_than_capacity_preserves_owner_order(self):
        class Memory:
            def __init__(self, **kwargs):
                self.queries = []

            def classify(self, query):
                return SimpleNamespace(slots=[], entities=[])

            def search(self, query, **kwargs):
                self.queries.append(query)
                return len(self.queries)

        count = server._MAX_PENDING + 1
        responses = self.run_requests(Memory, [
            ('recall', {'ownerId': 'a', 'query': str(i)}) for i in range(count)
        ])
        self.assertEqual(responses, [{'id': i, 'result': str(i + 1)} for i in range(count)])

    def test_failed_request_does_not_block_next_request(self):
        responses = self.run_requests(object, [
            ('flush', {'ownerId': 'a'}),
            ('recall', {'ownerId': 'a', 'query': ''}),
        ])
        self.assertIn('error', responses[0])
        self.assertEqual(responses[1], {'id': 1, 'result': ''})
