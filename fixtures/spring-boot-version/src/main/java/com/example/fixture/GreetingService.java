package com.example.fixture;

import org.springframework.stereotype.Service;

@Service
public class GreetingService {
    public String greeting() {
        return "hello";
    }
}
