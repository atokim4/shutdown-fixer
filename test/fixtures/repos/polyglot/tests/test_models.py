def test_default_model():
    assert pick_model() == "gpt-4o"


# gpt-4o retires on 2027-01-14, keep this list for the deny check
RETIRED = ["gpt-4o", "o3"]  # deprecated ids
