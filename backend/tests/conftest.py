import pytest

from app.auth import login_rate_limiter, rate_limiter


@pytest.fixture(autouse=True)
def _reset_rate_limiters():
    rate_limiter.reset()
    login_rate_limiter.reset()
    yield
    rate_limiter.reset()
    login_rate_limiter.reset()
