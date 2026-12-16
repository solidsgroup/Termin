"""Read the comment threads embedded by Word and Google Office editing."""
from io import BytesIO
from hashlib import sha256
import json
import re
from zipfile import ZipFile, BadZipFile
import xml.etree.ElementTree as ET

DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
MAX_DOCUMENT_BYTES = 32 * 1024 * 1024
W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
W14 = '{http://schemas.microsoft.com/office/word/2010/wordml}'
W15 = '{http://schemas.microsoft.com/office/word/2012/wordml}'
W16CID = '{http://schemas.microsoft.com/office/word/2016/wordml/cid}'
_EMAIL_MENTION = re.compile(r"(?<![\w@])@([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)")


def read_docx_comments(content: bytes) -> list[dict]:
    """Return Drive-shaped root comments, retaining replies and resolution state."""
    if len(content) > MAX_DOCUMENT_BYTES:
        raise ValueError('Word document exceeds the 32 MB comment-import limit.')
    try:
        with ZipFile(BytesIO(content)) as archive:
            def part(name):
                if name not in archive.namelist():
                    return None
                if archive.getinfo(name).file_size > MAX_DOCUMENT_BYTES:
                    raise ValueError('Word comment XML exceeds the import limit.')
                data = archive.read(name)
                if b'<!DOCTYPE' in data.upper() or b'<!ENTITY' in data.upper():
                    raise ValueError('Word comment XML contains unsupported entities.')
                return ET.fromstring(data)

            root = part('word/comments.xml')
            if root is None:
                return []
            if root.tag != W + 'comments':
                raise ValueError('Unsupported Word comment XML; existing tasks were preserved.')
            extended = part('word/commentsExtended.xml')
            ids = part('word/commentsIds.xml')
            durable = {} if ids is None else {
                node.get(W16CID + 'paraId'): node.get(W16CID + 'durableId') for node in ids
            }
            extensions = {} if extended is None else {
                node.get(W15 + 'paraId'): node for node in extended
            }
            comments = []
            identities = set()
            by_paragraph = {}
            parents = {}
            numeric_ids = set()
            for node in root.findall(W + 'comment'):
                identifier = node.get(W + 'id')
                if identifier is None or identifier in numeric_ids:
                    raise ValueError('Word comment identifiers are missing or duplicated.')
                numeric_ids.add(identifier)
                paragraphs = list(node.iter(W + 'p'))
                paragraph_ids = [p.get(W14 + 'paraId') for p in paragraphs]
                ext = next((extensions[p] for p in reversed(paragraph_ids) if p in extensions), None)
                text = '\n'.join(''.join(
                    (child.text or '') if child.tag == W + 't' else
                    '\t' if child.tag == W + 'tab' else
                    '\n' if child.tag in {W + 'br', W + 'cr'} else ''
                    for child in p.iter()) for p in paragraphs).strip()
                comment = {
                    'id': 'docx:' + identifier,
                    'content': text,
                    'createdTime': node.get(W + 'date'),
                    'modifiedTime': node.get(W + 'date'),
                    'author': {'displayName': node.get(W + 'author', '')},
                    'resolved': ext is not None and ext.get(W15 + 'done', '').lower() in {'1', 'true', 'on'},
                    'replies': [],
                    # Office editing exports @email as text, without Drive's
                    # structured assignment fields. Feed mentions through the
                    # existing identity/alias resolver, not display-name matching.
                    'mentionedEmailAddresses': sorted({
                        match.rstrip('.').lower() for match in _EMAIL_MENTION.findall(text)
                    }),
                }
                # Numeric Word IDs and paragraph IDs may be rewritten on save.
                # Author + creation time survives renumbering and text edits.
                # Without a timestamp, use content rather than risk ID reuse.
                identity = [node.get(W + 'author', ''), node.get(W + 'date') or text]
                durable_id = next((durable[p] for p in reversed(paragraph_ids) if durable.get(p)), None)
                stable_id = ('docx:durable:' + durable_id if durable_id else
                             'docx:' + sha256(json.dumps(identity).encode()).hexdigest())
                if stable_id in identities:
                    raise ValueError('Word comments have ambiguous identities; existing tasks were preserved.')
                identities.add(stable_id)
                comment['id'] = stable_id
                comments.append(comment)
                for p in paragraph_ids:
                    if p:
                        by_paragraph[p] = comment
                if ext is not None and ext.get(W15 + 'paraIdParent'):
                    parents[comment['id']] = ext.get(W15 + 'paraIdParent')
            if any(parent not in by_paragraph for parent in parents.values()):
                raise ValueError('Word comment reply is missing its parent; existing tasks were preserved.')
            roots = []
            for comment in comments:
                parent = by_paragraph.get(parents.get(comment['id']))
                seen = {comment['id']}
                while parent and parent['id'] in parents and parent['id'] not in seen:
                    seen.add(parent['id'])
                    ancestor = by_paragraph.get(parents[parent['id']])
                    if ancestor is None:
                        break
                    parent = ancestor
                if parent and parent['id'] not in seen:
                    parent['replies'].append({k: v for k, v in comment.items() if k != 'replies'})
                else:
                    if parent:
                        raise ValueError('Word comment replies contain a cycle.')
                    roots.append(comment)
            return roots
    except (BadZipFile, ET.ParseError, RuntimeError) as exc:
        raise ValueError('Could not read comments from the Word document.') from exc
