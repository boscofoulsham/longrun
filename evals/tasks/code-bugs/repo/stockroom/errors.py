class StockroomError(Exception):
    """Everything this package raises on purpose, apart from ValueError for bad arguments."""


class OutOfStock(StockroomError):
    def __init__(self, sku: str, wanted: int, available: int):
        super().__init__(f"{sku}: wanted {wanted}, {available} available")
        self.sku = sku
        self.wanted = wanted
        self.available = available


class Conflict(StockroomError):
    pass


class NotReserved(StockroomError):
    pass
