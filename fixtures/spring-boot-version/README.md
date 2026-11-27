# Supervisor fixture (disposable)

Spring Boot 3.4 service used by the Supervisor M1 acceptance scenarios.
Convention: controllers use constructor injection and delegate logic to a service.

Tests use Mockito's subclass mock maker (`src/test/resources/mockito-extensions`), so they run inside the Supervisor jail without JVM dynamic attach.
