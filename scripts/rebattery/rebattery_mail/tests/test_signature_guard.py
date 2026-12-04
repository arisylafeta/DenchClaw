"""REB-744: supply@ and buy@ never leave without that identity's signature."""
from contextlib import nullcontext
import pytest
from rebattery_mail import policy,send
from rebattery_mail.core import Refused


SUPPLY_HTML = '<div dir="ltr"><table><tr><td>Supply team</td></tr></table><div>rebattery.io</div></div>'
BUY_HTML = '<div dir="ltr"><table><tr><td>Sourcing team</td></tr></table><div>rebattery.io</div></div>'


def author(key, signature_html):
    return {'key':key,'address':key+'@rebattery.io','signature_html':signature_html}


def test_supply_and_buy_need_their_own_signature():
    policy.signature(author('supply',SUPPLY_HTML),{'body_html':'<p>Hello</p>'+SUPPLY_HTML})
    policy.signature(author('buy',BUY_HTML),{'body_html':'<p>Hello</p>'+BUY_HTML})
    with pytest.raises(Refused,match='signature_missing') as supply:
        policy.signature(author('supply',SUPPLY_HTML),{'body_html':'<p>Hello</p>'})
    assert supply.value.detail['identity'] == 'supply'
    assert 'Re-create the draft' in supply.value.detail['hint']
    with pytest.raises(Refused,match='signature_missing'):
        policy.signature(author('buy',BUY_HTML),{'body_html':'<p>Hello</p>'+SUPPLY_HTML})


def test_campaign_sends_go_out_unsigned():
    """Ari, 1 Dec 2026: campaigns to many people carry no signature; one-to-one mail still does."""
    policy.signature(author('supply',SUPPLY_HTML),{'body_html':'<p>Hello</p>','campaign_id':'supply-update-x'})
    policy.signature(author('supply',SUPPLY_HTML),{'body_html':'<p>Hello</p>','transport':'postmark-broadcast'})
    with pytest.raises(Refused,match='signature_missing'):
        policy.signature(author('supply',SUPPLY_HTML),{'body_html':'<p>Hello</p>','transport':'gmail'})
    with pytest.raises(Refused,match='signature_missing'):
        policy.signature(author('supply',SUPPLY_HTML),{'body_html':'<p>Hello</p>','transport':'postmark'})


def test_supply_signature_refused_when_identity_has_no_signature_configured():
    with pytest.raises(Refused,match='signature_missing'):
        policy.signature(author('supply',''),{'body_html':'<p>Hello</p>'})


def test_other_identities_are_untouched():
    policy.signature(author('alex','<div>Alex</div>'),{'body_html':'<p>Hello</p>'})
    policy.signature({'key':'hello','address':'hello@rebattery.io'},{'body_html':''})


def test_reflowed_signature_still_matches():
    reflowed = SUPPLY_HTML.replace('><','>\n  <')
    policy.signature(author('supply',SUPPLY_HTML),{'body_html':'<p>Hello</p>'+reflowed})


class FakeCursor:
    def __enter__(self): return self
    def __exit__(self,*exc): return False
    def execute(self,*args): return None
    def fetchone(self): return None
    def fetchall(self): return []


class FakeDb:
    def __enter__(self): return self
    def __exit__(self,*exc): return False
    def cursor(self,**kwargs): return FakeCursor()


class FakeDriver:
    def preflight(self,identity,message): return {}
    def refresh_replies(self,identity,message): return None


def test_preflight_refuses_an_unsigned_supply_send(monkeypatch):
    message = {'id':'m1','identity_key':'supply','purpose':'transactional','transport':'postmark-transactional',
               'personalization':{'identity_snapshot':{'key':'supply','address':'supply@rebattery.io'}},'body_html':'<p>Hello</p>','body_text':'Hello',
               'subject':'Hi','to_emails':[]}
    monkeypatch.setattr(send,'connection',lambda read_only=False: FakeDb())
    monkeypatch.setattr(send,'refresh_replies',lambda *args: None)
    monkeypatch.setattr(send.policy,'identity',lambda db,key,purpose,transport=None: (author(key,SUPPLY_HTML),transport))
    monkeypatch.setattr(send.policy,'thread_reply',lambda db,message: False)
    with pytest.raises(Refused,match='signature_missing'):
        send.preflight(message,FakeDriver())
    message['body_html'] = '<p>Hello</p>' + SUPPLY_HTML
    assert send.preflight(message,FakeDriver())['key'] == 'supply'


def test_recipient_vars_parse_and_reject(tmp_path):
    import pytest
    from rebattery_mail import campaign
    from rebattery_mail.core import Refused
    f = tmp_path / 'v.json'
    f.write_text('{"A@X.com":{"subject":"S","greeting":"Hi team,"}}')
    assert campaign.load_recipient_vars('@' + str(f)) == {'a@x.com': {'subject': 'S', 'greeting': 'Hi team,'}}
    assert campaign.load_recipient_vars(None) == {}
    with pytest.raises(Refused):
        campaign.load_recipient_vars('{"a@x.com":{"Bad-Key":"x"}}')


def test_postmark_read_retries_slow_calls(monkeypatch):
    import pytest
    from rebattery_mail import drivers, sync
    from rebattery_mail.core import ProviderError
    calls = []

    def flaky(path, method='GET', payload=None, timeout=20):
        calls.append(timeout)
        if len(calls) < 3:
            raise TimeoutError('slow')
        return {'ok': True}
    monkeypatch.setattr(drivers, 'postmark', flaky)
    client = sync.PostmarkClient()
    monkeypatch.setattr(client, 'sleep', lambda s: None)
    assert client.request('/x') == {'ok': True}
    assert len(calls) == 3 and calls[0] == 45

    def dead(*a, **k):
        raise TimeoutError('slow')
    monkeypatch.setattr(drivers, 'postmark', dead)
    with pytest.raises(ProviderError):
        client.request('/x')
