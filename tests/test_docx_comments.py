from datetime import datetime
from io import BytesIO
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZipFile

from app.docx_comments import DOCX_MIME, read_docx_comments
from app.google_drive_sync import fetch_google_drive_file, GoogleDriveSyncError


def document(comments='', extended=''):
    output = BytesIO()
    with ZipFile(output, 'w') as archive:
        archive.writestr('word/comments.xml', f'''<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">{comments}</w:comments>''')
        archive.writestr('word/commentsExtended.xml', f'''<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">{extended}</w15:commentsEx>''')
    return output.getvalue()


ROOT = '<w:comment w:id="0" w:author="Reviewer" w:date="2026-12-16T14:06:01Z"><w:p w14:paraId="A"><w:r><w:t>Fix the figure</w:t></w:r></w:p><w:p w14:paraId="B"><w:r><w:t>and caption</w:t></w:r></w:p></w:comment>'
REPLY = '<w:comment w:id="1" w:author="Author"><w:p w14:paraId="C"><w:r><w:t>Done</w:t></w:r></w:p></w:comment>'
EXTENDED = '<w15:commentEx w15:paraId="B" w15:done="1"/><w15:commentEx w15:paraId="C" w15:paraIdParent="B"/>'


class DocxCommentsTests(TestCase):
    def test_threads_resolution_and_stable_ids(self):
        comments = read_docx_comments(document(ROOT + REPLY, EXTENDED))
        self.assertEqual(len(comments), 1)
        self.assertTrue(comments[0]['id'].startswith('docx:'))
        self.assertEqual(comments[0]['content'], 'Fix the figure\nand caption')
        self.assertTrue(comments[0]['resolved'])
        self.assertEqual(comments[0]['replies'][0]['content'], 'Done')
        self.assertEqual(comments[0]['replies'][0]['author']['displayName'], 'Author')

    def test_missing_comments_is_empty_but_corruption_is_error(self):
        output = BytesIO()
        with ZipFile(output, 'w') as archive:
            archive.writestr('word/document.xml', '<document/>')
        self.assertEqual(read_docx_comments(output.getvalue()), [])
        with self.assertRaises(ValueError):
            read_docx_comments(b'incomplete download')

    def test_empty_drive_api_imports_word_comments_even_on_incremental_poll(self):
        with patch('app.google_drive_sync._drive_get', side_effect=[
            {'name': 'Revision.docx', 'mimeType': DOCX_MIME},
            {'comments': []}, document(ROOT + REPLY, EXTENDED),
        ]) as get:
            result = fetch_google_drive_file(SimpleNamespace(), 'drive-file-12345', modified_since=datetime(2026, 12, 16))
        self.assertTrue(result.complete_snapshot)
        self.assertEqual(len(result.comments), 1)
        self.assertEqual(result.comments[0].comment_id, read_docx_comments(document(ROOT))[0]['id'])
        self.assertTrue(result.comments[0].resolved)
        self.assertNotIn('startModifiedTime', get.call_args_list[1].kwargs['params'])
        self.assertEqual(get.call_args_list[2].kwargs['params'], {'alt': 'media'})

    def test_failed_document_is_not_an_empty_successful_sync(self):
        with patch('app.google_drive_sync._drive_get', side_effect=[
            {'name': 'Revision.docx', 'mimeType': DOCX_MIME}, {'comments': []}, b'broken',
        ]):
            with self.assertRaises(GoogleDriveSyncError):
                fetch_google_drive_file(SimpleNamespace(), 'drive-file-12345')

    def test_renumber_and_edit_preserve_identity_but_id_reuse_does_not(self):
        original = read_docx_comments(document(ROOT))[0]['id']
        changed = ROOT.replace('w:id="0"', 'w:id="77"').replace('Fix the figure', 'Fix both figures').replace('paraId="B"', 'paraId="ZZ"')
        self.assertEqual(read_docx_comments(document(changed))[0]['id'], original)
        replacement = ROOT.replace('2026-12-16T14:06:01Z', '2026-12-17T14:06:01Z')
        self.assertNotEqual(read_docx_comments(document(replacement))[0]['id'], original)
        with self.assertRaises(ValueError):
            read_docx_comments(document(ROOT + changed))

    def test_unchanged_file_skips_download_and_changed_file_invalidates_cache(self):
        from app.google_drive_sync import _docx_cache
        _docx_cache.clear()
        metadata = {'name': 'Revision.docx', 'mimeType': DOCX_MIME, 'version': '1'}
        with patch('app.google_drive_sync._drive_get', side_effect=[metadata, {'comments': []}, document(ROOT), {'version': '1'}]):
            first = fetch_google_drive_file(SimpleNamespace(id=99), 'cache-file-12345')
        self.assertTrue(first.docx_downloaded)
        with patch('app.google_drive_sync._drive_get', side_effect=[metadata, {'comments': []}]) as get:
            second = fetch_google_drive_file(SimpleNamespace(id=99), 'cache-file-12345')
        self.assertFalse(second.docx_downloaded)
        self.assertEqual(get.call_count, 2)
        self.assertEqual(first.comments, second.comments)
        with patch('app.google_drive_sync._drive_get', side_effect=[dict(metadata, version='2'), {'comments': []}, document(ROOT.replace('figure', 'table')), {'version': '2'}]):
            third = fetch_google_drive_file(SimpleNamespace(id=99), 'cache-file-12345')
        self.assertTrue(third.docx_downloaded)
        self.assertIn('table', third.comments[0].content)
        _docx_cache.clear()

    def test_file_change_during_download_is_rejected(self):
        with patch('app.google_drive_sync._drive_get', side_effect=[
            {'mimeType': DOCX_MIME, 'version': '1'}, {'comments': []}, document(ROOT), {'version': '2'},
        ] * 2):
            with self.assertRaisesRegex(GoogleDriveSyncError, 'changed during download'):
                fetch_google_drive_file(SimpleNamespace(id=99), 'race-file-12345')

    def test_durable_id_survives_author_timestamp_and_text_changes(self):
        def with_ids(root):
            output = BytesIO(document(root))
            with ZipFile(output, 'a') as archive:
                archive.writestr('word/commentsIds.xml', '<w:commentsIds xmlns:w="http://schemas.microsoft.com/office/word/2016/wordml/cid"><w:commentId w:paraId="B" w:durableId="123ABC"/></w:commentsIds>')
            return output.getvalue()
        original = read_docx_comments(with_ids(ROOT))[0]['id']
        changed = ROOT.replace('Reviewer', 'New Name').replace('14:06:01', '15:06:01').replace('figure', 'table')
        self.assertEqual(read_docx_comments(with_ids(changed))[0]['id'], original)

    def test_cache_expires_to_confirm_unchanged_missing_comments(self):
        from app.google_drive_sync import _docx_cache
        _docx_cache.clear()
        metadata = {'mimeType': DOCX_MIME, 'version': '1'}
        responses = [metadata, {'comments': []}, document(), {'version': '1'}]
        with patch('app.google_drive_sync.monotonic', return_value=0), patch('app.google_drive_sync._drive_get', side_effect=responses):
            fetch_google_drive_file(SimpleNamespace(id=99), 'expiry-file-12345')
        with patch('app.google_drive_sync.monotonic', return_value=31), patch('app.google_drive_sync._drive_get', side_effect=responses):
            result = fetch_google_drive_file(SimpleNamespace(id=99), 'expiry-file-12345')
        self.assertTrue(result.docx_downloaded)
        _docx_cache.clear()

    def test_manual_refresh_bypasses_cache(self):
        from app.google_drive_sync import _docx_cache
        _docx_cache.clear()
        metadata = {'mimeType': DOCX_MIME, 'version': '1'}
        responses = [metadata, {'comments': []}, document(ROOT), {'version': '1'}]
        with patch('app.google_drive_sync._drive_get', side_effect=responses):
            fetch_google_drive_file(SimpleNamespace(id=99), 'manual-file-12345')
        with patch('app.google_drive_sync._drive_get', side_effect=[metadata, {'comments': []}, document(ROOT.replace('figure','table')), {'version': '1'}]):
            result = fetch_google_drive_file(SimpleNamespace(id=99), 'manual-file-12345', force_document_download=True)
        self.assertTrue(result.docx_downloaded)
        self.assertIn('table',result.comments[0].content)
        _docx_cache.clear()

    def test_word_assignments_include_reply_mentions_and_ignore_bare_addresses(self):
        root = ROOT.replace('Fix the figure', '@FIRST@example.com, @first@example.com fix it; contact unrelated@example.com')
        reply = REPLY.replace('Done', '@second@example.com Done')
        with patch('app.google_drive_sync._drive_get', side_effect=[
            {'mimeType': DOCX_MIME}, {'comments': []}, document(root + reply, EXTENDED),
        ]):
            result = fetch_google_drive_file(SimpleNamespace(), 'mentions-file-12345')
        self.assertEqual(result.comments[0].assignee_emails, ('first@example.com', 'second@example.com'))
