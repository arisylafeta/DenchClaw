"""New companies from the dismantler research list enter as Prospects, with the batch purpose recorded."""
import pytest

from load_dismantler_seed import add_prospect


class Cursor:
    def __init__(self):
        self.calls = []

    def execute(self, sql, params=()):
        self.calls.append((sql, params))


def test_a_new_company_is_a_prospect_with_the_batch_purpose_in_source_detail():
    cur = Cursor()
    add_prospect(cur, "co1", {"name": "Scrap Yard Ltd", "country": "UK"}, "  UK dismantler outreach, Jan 2027 ")
    (sql, params), = cur.calls
    assert "'prospect'" in sql
    assert params == ("co1", "Scrap Yard Ltd", "UK", "Dismantler list: UK dismantler outreach, Jan 2027")


def test_a_long_purpose_is_cut_to_the_column_limit_used_elsewhere():
    cur = Cursor()
    add_prospect(cur, "co1", {"name": "A"}, "x" * 500)
    assert len(cur.calls[0][1][3]) == 300


@pytest.mark.parametrize("purpose", [None, "", "   "])
def test_a_batch_with_no_purpose_cannot_add_a_company(purpose):
    cur = Cursor()
    with pytest.raises(SystemExit):
        add_prospect(cur, "co1", {"name": "A"}, purpose)
    assert cur.calls == []
