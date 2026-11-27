package demo;

import static org.junit.jupiter.api.Assertions.assertEquals;
import org.junit.jupiter.api.Test;

class ClampOracleTest {
    @Test
    void lower() {
        assertEquals(0, Clamp.clamp(-5, 0, 10));
    }

    @Test
    void upper() {
        assertEquals(10, Clamp.clamp(15, 0, 10));
    }

    @Test
    void inside() {
        assertEquals(4, Clamp.clamp(4, 0, 10));
    }
}
