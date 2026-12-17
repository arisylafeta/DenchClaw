"""The one list of free consumer mail providers (UK and EU markets), shared by the mail sync, the marketplace sync,
the inbox checks and the relay scripts. A free-mail address says nothing about a company, so its owner is an
individual and never gets a company named after the domain.

Matching is on the whole domain after the @ (lower case, trailing dot removed), never on its first label: a company
on mail.acme.com or me.acme.com is not free-mail. Country variants are listed explicitly (yahoo.co.uk, not "any
yahoo.*"), so a lookalike on another TLD is not swallowed.
"""

# Brands that sit on many country domains: brand -> TLDs. Expanded into exact domains below.
_COUNTRY_BRANDS = {
    'yahoo': ('com', 'co.uk', 'fr', 'de', 'it', 'es', 'ie', 'nl', 'se', 'no', 'dk', 'fi', 'pl', 'gr', 'ro', 'at', 'be',
              'ca', 'com.au', 'co.in', 'in', 'com.br', 'co.jp', 'com.mx', 'com.ar', 'com.sg', 'co.za'),
    'hotmail': ('com', 'co.uk', 'fr', 'de', 'it', 'es', 'nl', 'be', 'se', 'dk', 'no', 'fi', 'gr', 'pt', 'at', 'ch',
                'ie', 'ro', 'com.au', 'co.jp'),
    'live': ('com', 'co.uk', 'fr', 'de', 'it', 'nl', 'be', 'se', 'dk', 'no', 'fi', 'ie', 'at', 'com.au'),
    'outlook': ('com', 'fr', 'de', 'it', 'es', 'ie', 'nl', 'be', 'at', 'pt', 'sk', 'dk', 'com.au'),
    'msn': ('com', 'co.uk', 'fr', 'de', 'it', 'es', 'nl', 'be'),
    'gmx': ('com', 'net', 'de', 'at', 'ch', 'co.uk', 'fr', 'es', 'eu'),
    'yandex': ('com', 'ru', 'ua', 'by', 'kz'),
    'zoho': ('com', 'eu'),
}

_SINGLE = (
    # Google, Apple, AOL
    'gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'aol.co.uk', 'aol.fr', 'aol.de',
    'ymail.com', 'rocketmail.com',
    # Proton and other privacy mail
    'protonmail.com', 'protonmail.ch', 'proton.me', 'pm.me', 'tutanota.com', 'tutanota.de', 'tutamail.com', 'tuta.io',
    'tuta.com', 'hey.com', 'fastmail.com', 'fastmail.fm', 'zohomail.com', 'zohomail.eu', 'mail.com', 'email.com',
    'inbox.com', 'hushmail.com', 'runbox.com', 'posteo.de', 'posteo.net', 'mailbox.org', 'disroot.org',
    # Germany, Austria, Switzerland
    'web.de', 't-online.de', 'freenet.de', 'arcor.de', 'online.de', 'bluewin.ch', 'sunrise.ch', 'a1.net', 'aon.at',
    # France
    'orange.fr', 'wanadoo.fr', 'free.fr', 'laposte.net', 'sfr.fr', 'neuf.fr', 'bbox.fr', 'numericable.fr',
    # Italy, Spain, Portugal
    'libero.it', 'virgilio.it', 'tiscali.it', 'alice.it', 'tin.it', 'email.it', 'fastwebnet.it', 'telefonica.net',
    'terra.es', 'sapo.pt',
    # Netherlands, Belgium, Nordics
    'ziggo.nl', 'kpnmail.nl', 'kpnplanet.nl', 'home.nl', 'planet.nl', 'hetnet.nl', 'xs4all.nl', 'telenet.be',
    'skynet.be', 'telia.com', 'online.no', 'tele2.se', 'comhem.se',
    # UK and Ireland
    'sky.com', 'btinternet.com', 'btopenworld.com', 'bt.com', 'virginmedia.com', 'virgin.net', 'talktalk.net',
    'tiscali.co.uk', 'ntlworld.com', 'blueyonder.co.uk', 'plus.net', 'eircom.net', 'o2.co.uk', 'mail.co.uk',
    'googlemail.co.uk', 'live.ie',
    # Central and Eastern Europe, Russia, China
    'mail.ru', 'inbox.ru', 'list.ru', 'bk.ru', 'rambler.ru', 'seznam.cz', 'email.cz', 'centrum.cz', 'wp.pl', 'o2.pl',
    'interia.pl', 'interia.eu', 'onet.pl', 'onet.eu', 'op.pl', 'poczta.fm', 'gazeta.pl', 'ukr.net', 'i.ua', 'meta.ua',
    'abv.bg', 'freemail.hu', 'citromail.hu', 'azet.sk', 'centrum.sk', 'qq.com', 'foxmail.com', '163.com', '126.com',
    'sina.com', 'sohu.com', 'yeah.net', 'vip.qq.com',
)


def _build():
    domains = set(_SINGLE)
    for brand, tlds in _COUNTRY_BRANDS.items():
        domains.update(f'{brand}.{tld}' for tld in tlds)
    return frozenset(domains)


FREE_MAIL_DOMAINS = _build()


def domain_of(value):
    """The lower-cased domain of an address, or of a bare domain; '' when there is none."""
    return (value or '').rpartition('@')[2].strip().lower().rstrip('.')


def is_free_mail_domain(value):
    """True when the address or domain is a known free consumer provider. An empty domain is not (callers that treat
    'no domain' as free-mail say so themselves)."""
    return domain_of(value) in FREE_MAIL_DOMAINS
